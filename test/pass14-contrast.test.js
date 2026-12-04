'use strict';

/**
 * Pass 14 verification test — Google-colours contrast.
 *
 * WCAG contrast ratios computed from the REAL palette in src/themes.js
 * (relativeLuminance — the same math the theme module ships) and
 * cross-checked against the CSS tokens in public/style.css, so a
 * palette drift in either place fails here. No eyeballing.
 *
 * Thresholds: >= 4.5:1 for normal text, >= 3:1 for large text / UI
 * graphics. The palette:
 *   Light (Day):  ink #202124, ink-soft #3c4043, muted #5f6368 on
 *                 bg #ffffff / surface #f8f9fa; primary #1a73e8
 *                 (white text on filled primary buttons).
 *   Dark (Night): ink #e8eaed, ink-soft #c8cdd2, muted #9aa0a6 on
 *                 bg #202124 / surface #303134; primary #8ab4f8
 *                 (DARK #202124 text on filled primary buttons —
 *                 white text on #8ab4f8 would be unreadable; see
 *                 the [data-theme="dark"] .btn rule in style.css).
 *
 * Day --amber-ink was marginal (#b06000: 4.41:1 on --surface, 4.34:1
 * on --amber-bg) and was darkened to #935900 in the Pass 14 contrast
 * fix: it now reads 5.72:1 on white, 5.43:1 on --surface and 5.34:1
 * on --amber-bg — all above the 4.5:1 normal-text bar. The exact-value
 * checks below pin those measured ratios.
 *
 * Run with: node test/pass14-contrast.test.js
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PRESET_THEMES, relativeLuminance } = require('../src/themes');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

function ratio(fg, bg) {
  const a = relativeLuminance(fg);
  const b = relativeLuminance(bg);
  assert.notEqual(a, null, `${fg} is a valid hex colour`);
  assert.notEqual(b, null, `${bg} is a valid hex colour`);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}
const r2 = (fg, bg) => Math.round(ratio(fg, bg) * 100) / 100;

async function main() {
  const root = path.join(__dirname, '..');
  const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');

  // --- relativeLuminance itself ---------------------------------------
  check('relativeLuminance: white is 1, black is 0',
    relativeLuminance('#ffffff') === 1 && relativeLuminance('#000000') === 0);
  check('relativeLuminance: null for non-hex input',
    relativeLuminance('red') === null && relativeLuminance('#xyz') === null
    && relativeLuminance(null) === null && relativeLuminance('#12345') === null);
  check('relativeLuminance: mid grey is between black and white',
    relativeLuminance('#808080') > 0.2 && relativeLuminance('#808080') < 0.3);

  // --- the palette objects carry the exact Google colours -------------
  const light = PRESET_THEMES.light;
  const dark = PRESET_THEMES.dark;
  check('light palette is the Google Day palette',
    light.bg === '#ffffff' && light.surface === '#f8f9fa' && light.ink === '#202124'
    && light.inkSoft === '#3c4043' && light.muted === '#5f6368' && light.line === '#dadce0'
    && light.accent === '#1a73e8');
  check('dark palette is the Google Night palette',
    dark.bg === '#202124' && dark.surface === '#303134' && dark.ink === '#e8eaed'
    && dark.inkSoft === '#c8cdd2' && dark.muted === '#9aa0a6' && dark.line === '#5f6368'
    && dark.accent === '#8ab4f8');

  // --- CSS tokens match the JS palette (no drift between layers) -----
  function themeVars(cssText, theme) {
    const sel = theme === 'root' ? ':root' : `\\[data-theme="${theme}"\\]`;
    const m = cssText.match(new RegExp(`${sel}\\s*\\{([^}]*)\\}`));
    if (!m) return null;
    const out = {};
    for (const hit of m[1].matchAll(/--([a-z-]+):\s*([^;]+);/g)) out[hit[1]] = hit[2].trim();
    return out;
  }
  const dayCss = themeVars(css, 'root');
  const nightCss = themeVars(css, 'dark');
  for (const [key, jsKey] of [['bg', 'bg'], ['surface', 'surface'], ['ink', 'ink'],
    ['ink-soft', 'inkSoft'], ['muted', 'muted'], ['line', 'line'], ['primary', 'accent']]) {
    check(`CSS Day --${key} matches the light palette (${dayCss && dayCss[key]})`,
      !!dayCss && dayCss[key] === light[jsKey]);
    check(`CSS Night --${key} matches the dark palette (${nightCss && nightCss[key]})`,
      !!nightCss && nightCss[key] === dark[jsKey]);
  }

  // --- Light normal text >= 4.5:1 --------------------------------------
  const lightText = [
    ['ink on page bg', light.ink, light.bg, 16.10],
    ['ink on surface', light.ink, light.surface, null],
    ['ink-soft on page bg', light.inkSoft, light.bg, 10.47],
    ['muted on page bg', light.muted, light.bg, 6.05],
    ['muted on surface', light.muted, light.surface, null],
    ['sidebar text on sidebar', light.sidebarText, light.sidebar, null],
    ['sidebar muted on sidebar', light.sidebarMuted, light.sidebar, null],
    ['white button text on primary', '#ffffff', light.accent, 4.51],
    ['primary link/brand on white', light.accent, light.bg, 4.51],
  ];
  for (const [name, fg, bg, exact] of lightText) {
    const r = ratio(fg, bg);
    check(`light normal text ${name}: ${r.toFixed(2)}:1 (>= 4.5:1)`, r >= 4.5);
    if (exact !== null) check(`light exact ratio ${name} is ${exact}:1`, r2(fg, bg) === exact);
  }

  // --- Dark normal text >= 4.5:1 ---------------------------------------
  const darkText = [
    ['ink on page bg', dark.ink, dark.bg, 13.36],
    ['ink on surface', dark.ink, dark.surface, null],
    ['ink-soft on page bg', dark.inkSoft, dark.bg, null],
    ['muted on page bg', dark.muted, dark.bg, 6.10],
    ['muted on surface', dark.muted, dark.surface, null],
    ['sidebar text on sidebar', dark.sidebarText, dark.sidebar, null],
    ['sidebar muted on sidebar', dark.sidebarMuted, dark.sidebar, null],
    ['dark button text on primary', '#202124', dark.accent, 7.64],
    ['primary link/brand on dark bg', dark.accent, dark.bg, 7.64],
    ['primary link/brand on dark surface', dark.accent, dark.surface, 6.17],
  ];
  for (const [name, fg, bg, exact] of darkText) {
    const r = ratio(fg, bg);
    check(`dark normal text ${name}: ${r.toFixed(2)}:1 (>= 4.5:1)`, r >= 4.5);
    if (exact !== null) check(`dark exact ratio ${name} is ${exact}:1`, r2(fg, bg) === exact);
  }

  // --- Large text / UI graphics >= 3:1 --------------------------------
  const largeUi = [
    ['light primary on surface (bars, icons)', light.accent, light.surface],
    ['light primary-hover button, white on hover blue', '#ffffff', '#1765cc'],
    ['dark primary on hover surface', dark.accent, dark.hover],
    ['dark active nav text (white) on active overlay', '#ffffff', dark.sidebar],
  ];
  for (const [name, fg, bg] of largeUi) {
    const r = ratio(fg, bg);
    check(`large/UI ${name}: ${r.toFixed(2)}:1 (>= 3:1)`, r >= 3);
  }

  // --- links + active nav use their own tokens (not --primary) --------
  // Pass 14 contrast fix: Day --link and --side-active-text are #1765cc
  // (links/active nav used to take --primary #1a73e8: 4.27:1 / 3.93:1);
  // both now clear 4.5:1 on their surfaces.
  const dayLink = themeVars(css, 'root')['link'];
  const dayActive = themeVars(css, 'root')['side-active-text'];
  check(`light link on surface is ${r2(dayLink, light.surface)}:1 (>= 4.5:1)`,
    ratio(dayLink, light.surface) >= 4.5);
  check('light link on surface exact ratio is 5.28:1', r2(dayLink, light.surface) === 5.28);
  check(`light active nav text on active bg is ${r2(dayActive, '#e8f0fe')}:1 (>= 4.5:1)`,
    ratio(dayActive, '#e8f0fe') >= 4.5);
  check('light active nav text exact ratio is 4.86:1', r2(dayActive, '#e8f0fe') === 4.86);

  // --- the dark primary button really uses dark text ------------------
  // (white text on #8ab4f8 would be 1.9:1 — unreadable).
  check('dark .btn rule sets dark ink on the light primary',
    css.includes('[data-theme="dark"] .btn { color: #202124; }'));
  check('white text on dark primary would FAIL 4.5:1 (so dark text is required)',
    ratio('#ffffff', dark.accent) < 4.5);

  // --- amber-ink: fixed in the Pass 14 contrast pass ------------------
  // Day --amber-ink was #b06000 (4.41:1 on --surface, 4.34:1 on
  // --amber-bg) and is now #935900 — all three backgrounds clear 4.5:1.
  const amberDay = themeVars(css, 'root')['amber-ink'];
  const amberNight = themeVars(css, 'dark')['amber-ink'];
  check('Day amber-ink reads >= 4.5:1 on pure white',
    ratio(amberDay, '#ffffff') >= 4.5);
  check(`Day amber-ink on --surface is ${r2(amberDay, '#f8f9fa')}:1 (>= 4.5:1)`,
    ratio(amberDay, '#f8f9fa') >= 4.5);
  check('Day amber-ink on --surface exact ratio is 5.43:1',
    r2(amberDay, '#f8f9fa') === 5.43);
  check(`Day amber-ink on --amber-bg is ${r2(amberDay, '#fef7e0')}:1 (>= 4.5:1)`,
    ratio(amberDay, '#fef7e0') >= 4.5);
  check('Day amber-ink on --amber-bg exact ratio is 5.34:1',
    r2(amberDay, '#fef7e0') === 5.34);
  check('Night amber-ink reads >= 4.5:1 on --surface and --amber-bg',
    ratio(amberNight, '#303134') >= 4.5 && ratio(amberNight, '#3a2f10') >= 4.5);
  check('--amber itself is a fill, never text (1.93:1 on white in Day)',
    ratio('#f9ab00', '#ffffff') < 3);

  console.log(`\n[pass14] contrast: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
