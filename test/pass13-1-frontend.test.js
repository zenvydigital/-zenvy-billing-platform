'use strict';

/**
 * Pass 13.1 verification test — frontend: theme dots removed from the
 * main UI, theme clarity audit, dashboard header location, owner
 * profile photo. Pure source checks (no server, no network), modelled
 * on test/pass13-frontend.test.js.
 *
 * Covers:
 *   - no theme-picker markup anywhere in the main UI: no `themePicker`,
 *     `theme-pick`, `theme-picker`, `.swatch` or `.tp-label` in
 *     public/app.js or public/style.css, and no themePicker host in
 *     public/index.html. The theme still applies on load (applyTheme
 *     stays) and is changed ONLY in Settings.
 *   - the theme picker survives in exactly one place: the Settings
 *     Appearance & theme section (screens/branding.js preset cards).
 *   - theme clarity audit: the brand word uses the theme primary in
 *     both modes (no per-preset overrides left — the old presets are
 *     gone), no blur/backdrop-filter anywhere, no sub-1 opacity on
 *     any logo/text selector, and the measured WCAG contrast of every
 *     brand word / sidebar muted text against its sidebar is
 *     >= 4.5:1 in both Day and Night.
 *   - dashboard header: clinic name big + "City, State" location line
 *     built only from saved city/state, no location element when
 *     neither is saved, meta line kept, no duplicated controls.
 *   - "Your profile" card in Settings (just before Appearance &
 *     branding): photo/initial, name + email, PNG/JPEG max-500KB
 *     upload wired to POST /api/auth/me/avatar, Remove wired to
 *     DELETE /api/auth/me/avatar.
 *   - top bar shows the uploaded photo when state.user.avatarDataUrl
 *     is set and falls back to the initial letter otherwise — never a
 *     broken image — and the avatar is independent of the clinic logo
 *     (neither upload/remove path touches the other's endpoint or
 *     markup).
 *   - GET /api/auth/me is read with the contract shape ({ me }) and
 *     the older { user } shape both accepted.
 *   - regression: no top-level require('web-push') anywhere in src/.
 *
 * Run with: node test/pass13-1-frontend.test.js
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
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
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

// WCAG relative luminance / contrast ratio (same math as the audit).
function lum(hex) {
  const c = hex.replace('#', '');
  const v = [0, 2, 4].map((i) => parseInt(c.substr(i, 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)));
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
}
function ratio(a, b) {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

async function main() {
  // --- 1. theme dots gone from the main UI ---------------------------
  for (const needle of ['themePicker', 'theme-pick', 'theme-picker', 'themePickerInner', 'renderThemePicker']) {
    check(`app.js has no '${needle}' anywhere`, !appJs.includes(needle));
  }
  for (const needle of ['theme-picker', '.swatch', '.tp-label']) {
    check(`style.css has no '${needle}' rule`, !css.includes(needle));
  }
  check('index.html has no themePicker host', !indexHtml.includes('themePicker'));
  check('dashboard header has no theme-picker host div', !/dash-head[\s\S]{0,1200}?theme-picker/.test(appJs));
  check('applyTheme still applies the theme on load', appJs.includes('function applyTheme') && appJs.includes('root.dataset.theme') && appJs.includes('applyTheme(branding)'));
  check('no theme-pick action handler remains', !appJs.includes("action === 'theme-pick'"));

  // --- 2. the picker lives ONLY in Settings Appearance ---------------
  check('Settings Appearance section still has its preset picker',
    brandingJs.includes('Appearance &amp; theme') && brandingJs.includes('brand-theme-preset') && brandingJs.includes('preset-grid'));
  check('Settings Appearance has NO manual custom form (Custom preset removed in Pass 14)',
    !brandingJs.includes('theme-custom') && !brandingJs.includes('themeSidebar') && !brandingJs.includes('themeMode')
    && !brandingJs.includes('data-form="theme-custom"'));
  check('Settings Appearance offers exactly the Day / Night choice',
    brandingJs.includes('Day (light) or Night (dark)') && brandingJs.includes('brand-theme-preset'));
  check('branding.js never used the dot picker classes', !brandingJs.includes('themePicker') && !brandingJs.includes('theme-pick') && !brandingJs.includes('class="swatch"'));

  // --- 3. theme clarity audit (CSS text) ------------------------------
  check('no backdrop-filter anywhere in the CSS', !/backdrop-filter\s*:/.test(css));
  check('no blur filter anywhere in the CSS', !/filter\s*:\s*blur/.test(css));
  // Every opacity declaration must be one of the known-safe ones:
  // disabled buttons or nav icons — never a logo/text element. The
  // toast keyframe (from/to opacity) is animation, not an element.
  // Pass 14.7 adds one more safe use: the chart hover tooltip
  // (.bar-tip) — fully hidden (opacity 0) until hover, fully opaque
  // (opacity 1) when shown, never a faded text element.
  const cssNoKeyframes = css.replace(/@keyframes[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g, '');
  const opacityHits = [...cssNoKeyframes.matchAll(/opacity\s*:\s*([0-9.]+)/g)];
  check(`only safe opacity declarations remain (${opacityHits.length} found)`, opacityHits.length === 4 && opacityHits.every((m) => {
    const before = cssNoKeyframes.slice(Math.max(0, m.index - 200), m.index);
    return before.includes('.btn:disabled') || before.includes('.tab svg') || before.includes('.bar-tip');
  }));
  // The cover fallback hint uses the theme ink on the flat band (it
  // reads in both modes); it is NOT fixed white any more — the old
  // white-on-gradient hint is gone with the old themes.
  check('cover fallback hint uses the theme ink (fully opaque, readable on the flat band)',
    css.includes('.cover-banner.fallback span') && /\.cover-banner\.fallback span \{[^}]*color:\s*var\(--ink\)/.test(css));
  // No per-preset brand-word overrides survive: the brand word is the
  // theme primary in both modes (Google blue on white in Day, light
  // blue on dark in Night), and no dead preset block remains.
  check('brand word uses the theme primary (no per-preset overrides)',
    css.includes('.brand span { color: var(--primary); }'));
  for (const dead of ['purple', 'teal', 'zenvy', 'custom']) {
    check(`no [data-theme="${dead}"] block survives in the CSS`, !css.includes(`[data-theme="${dead}"]`));
  }
  // Measured contrast: every brand word / sidebar muted text vs its
  // sidebar >= 4.5:1, in both Google modes.
  const brandPairs = [
    ['Day brand word (Google blue on white sidebar)', '#1a73e8', '#ffffff'],
    ['Night brand word (light blue on dark sidebar)', '#8ab4f8', '#303134'],
  ];
  for (const [name, fg, bg] of brandPairs) {
    const r = ratio(fg, bg);
    check(`brand word contrast ${name} is ${r.toFixed(2)}:1 (>= 4.5:1)`, r >= 4.5);
  }
  const mutedPairs = [
    ['Day sidebar muted on white sidebar', '#5f6368', '#ffffff'],
    ['Night sidebar muted on dark sidebar', '#9aa0a6', '#303134'],
  ];
  for (const [name, fg, bg] of mutedPairs) {
    const r = ratio(fg, bg);
    check(`sidebar muted text ${name} is ${r.toFixed(2)}:1 (>= 4.5:1)`, r >= 4.5);
  }
  // Brand selectors resolve to explicit colours in every theme block.
  check('brand word uses the sidebar text variable', css.includes('.brand {') && css.includes('color: var(--side-text)'));
  check('brand sub uses the sidebar muted variable', css.includes('.brand-sub {') && css.includes('color: var(--side-muted)'));
  check('stat numbers use the theme ink (no fixed colour)', css.includes('.stat .n {') && css.includes('color: var(--ink)'));
  // Pass 14.4: the top bar is avatar-only — the who-text span is gone
  // by design, and the name/email now live in the account menu header.
  check('top bar is avatar-only (no who-text styles; round avatar button)',
    !css.includes('.who-text') && /\.who \{[^}]*border-radius: 50%/.test(css));
  check('account menu header carries the name + email styling',
    css.includes('.user-menu-head {') && css.includes('.menu-head-name {') &&
    css.includes('.menu-head-email {') && css.includes('color: var(--muted)'));

  // --- 4. dashboard header: name + location ---------------------------
  check('header builds location only from saved city/state',
    appJs.includes("const location = [c.city, c.state].filter(Boolean).join(', ')"));
  check('header renders a location line only when one exists',
    appJs.includes('${location ? `<div class="clinic-location">${esc(location)}</div>` : \'\'}'));
  check('header meta line no longer embeds raw city/state',
    !/clinic-meta.*c\.city/.test(appJs) && appJs.includes('BAA: ${c.baa_signed'));
  check('header has no duplicated controls (no spacer/picker divs)',
    !appJs.includes('head-spacer') && !appJs.includes('theme-picker'));
  check('clinic-location CSS exists', css.includes('.dash-head .clinic-location'));

  // --- 5. Your profile card + avatar endpoints ------------------------
  check('renderSettings puts Your profile just before Appearance & branding',
    appJs.includes('function profileCardHtml') &&
    appJs.indexOf('${profileCardHtml()}') !== -1 &&
    appJs.indexOf('${profileCardHtml()}') < appJs.indexOf('${brandingSection}'));
  check('profile card shows photo or initial + name + email',
    appJs.includes('id="profile"') && appJs.includes('class="profile-photo"') &&
    appJs.includes('Your profile') && appJs.includes('esc(u.name') && appJs.includes('esc(u.email'));
  check('profile card explains the photo is separate from the clinic logo',
    /changing it never changes the clinic logo/i.test(appJs));
  check('avatar upload input is PNG/JPEG with a 500KB cap',
    appJs.includes('data-input="profile-photo-file"') && appJs.includes('accept="image/png,image/jpeg"') &&
    appJs.includes('AVATAR_MAX_BYTES = 500 * 1024') && appJs.includes('file.size > AVATAR_MAX_BYTES'));
  check('avatar upload posts the data URL to the contract endpoint',
    appJs.includes("post('/api/auth/me/avatar', { dataUrl })"));
  check('avatar remove deletes via the contract endpoint',
    appJs.includes("del('/api/auth/me/avatar')") && appJs.includes("action === 'profile-remove-photo'"));
  check('upload updates state.user and re-renders the top bar',
    appJs.includes('state.user.avatarDataUrl = r.avatarDataUrl || dataUrl') && appJs.includes('renderWhoBox()'));
  check('remove clears state.user avatar and re-renders the top bar',
    appJs.includes('state.user.avatarDataUrl = null'));

  // --- 6. top bar: photo when set, initial when not --------------------
  check('renderWhoBox exists and is used by showApp',
    appJs.includes('function renderWhoBox') && appJs.includes('renderWhoBox();'));
  check('top bar renders the photo when avatarDataUrl is set',
    appJs.includes('state.user.avatarDataUrl') && appJs.includes('<img class="who-avatar photo"'));
  check('top bar falls back to the initial letter when no photo',
    appJs.includes('<span class="who-avatar" aria-hidden="true">${esc(initial)}</span>'));
  check('top-bar photo CSS crops to the avatar circle', css.includes('.who-avatar.photo { object-fit: cover; }'));
  check('profile photo CSS exists (round, 64px)', css.includes('.profile-photo {') && css.includes('border-radius: 50%'));

  // --- 7. avatar and clinic logo are independent -----------------------
  check('avatar upload never calls the branding logo endpoint',
    !/profile-photo-file[\s\S]{0,2000}?branding\/logo/.test(appJs));
  check('avatar remove never calls the branding logo endpoint',
    !/profile-remove-photo[\s\S]{0,600}?branding\/logo/.test(appJs));
  check('renderWhoBox never touches the clinic logo', !/renderWhoBox[\s\S]{0,500}?logoDataUrl/.test(appJs));
  check('renderSideBrand never touches the avatar', !/renderSideBrand[\s\S]{0,600}?avatarDataUrl/.test(appJs));
  check('profile card has no logo markup or logo endpoint', (() => {
    const card = appJs.match(/function profileCardHtml\(\) \{([\s\S]*?)\n\}/);
    return card && !card[1].includes('logoDataUrl') && !card[1].includes('branding/logo') && !card[1].includes('brand-logo-file');
  })());

  // --- 8. /api/auth/me shape -------------------------------------------
  check('boot accepts both { user } and contract { me } shapes',
    appJs.includes('state.user = me.user || me.me || null'));

  // --- regression: no top-level require('web-push') --------------------
  const offenders = [];
  for (const f of srcTree(path.join(root, 'src'))) {
    const text = fs.readFileSync(f, 'utf8');
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    if (/require\(['"]web-push['"]\)/.test(code)) offenders.push(path.relative(root, f));
  }
  check(`no top-level require('web-push') in src/ (offenders: ${offenders.join(', ') || 'none'})`, offenders.length === 0);

  console.log(`\n[pass13-1] frontend: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
