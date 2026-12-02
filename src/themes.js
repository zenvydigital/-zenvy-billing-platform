'use strict';

/**
 * Theme presets — single source of truth for the Pass 13 dashboard look.
 *
 *   THEME_PRESETS — the picker list: [{ id, name, sidebar, accent, mode }].
 *     (sidebar may be a CSS gradient string for purple — the frontend
 *     uses it as a swatch background.)
 *   resolveTheme({ preset, sidebar, accent, mode }) — the fully resolved
 *     theme the frontend renders. It returns EXACTLY these fields, no
 *     more, no less:
 *       { preset, sidebar, sidebarText, sidebarMuted, sidebarHover,
 *         sidebarActive, sidebarBorder, accent, mode,
 *         bg, surface, ink, inkSoft, muted, line, lineSoft, hover }
 *
 *   sidebarHover / sidebarActive — hover and active nav backgrounds for
 *     the sidebar (white rgba overlays on dark sidebars; a light tint on
 *     the white teal sidebar). sidebarBorder — the sidebar's right-edge
 *     border colour. lineSoft / hover — the page's soft border and hover
 *     grey.
 *
 * Presets:
 *   purple "Purple" (DEFAULT — Design 4, Rza's pick).
 *   zenvy  "Zenvy Navy + Gold" — follows the Zenvy logo (navy + gold);
 *     still a one-tap preset, and the logo mark stays in the sidebar
 *     in every theme.
 *   teal   "Teal Light"
 *   dark   "Dark"
 *   custom "Custom (manual)" — sidebar / accent / mode come from the stored
 *     theme_sidebar / theme_accent / theme_mode columns; sidebarText /
 *     sidebarMuted / sidebarHover / sidebarActive / sidebarBorder are
 *     derived from the sidebar colour by relative luminance (dark sidebar
 *     -> white rgba overlays, light sidebar -> dark rgba overlays); the
 *     rest follows the mode (light values as zenvy, dark as dark).
 *
 * resolveTheme never throws for missing / partial input: unknown or
 * missing preset ids resolve as 'purple', and missing custom values fall
 * back to the zenvy defaults.
 */

const LIGHT = {
  bg: '#f8f9fa',
  surface: '#ffffff',
  ink: '#202124',
  inkSoft: '#3c4043',
  muted: '#5f6368',
  line: '#dadce0',
  lineSoft: '#e8eaed',
  hover: '#f1f3f4',
};

const DARK = {
  bg: '#121417',
  surface: '#1e2126',
  ink: '#e8eaed',
  inkSoft: '#c8cdd2',
  muted: '#9aa0a6',
  line: '#3c4043',
  lineSoft: '#2a2e35',
  hover: '#2a2e35',
};

// White rgba overlays for dark sidebars; light tints for the white teal sidebar.
const DARK_SIDEBAR_NAV = {
  sidebarHover: 'rgba(255,255,255,.08)',
  sidebarActive: 'rgba(255,255,255,.13)',
  sidebarBorder: 'rgba(255,255,255,.10)',
};
const LIGHT_SIDEBAR_NAV = {
  sidebarHover: '#f1f3f4',
  sidebarActive: '#ccfbf1',
  sidebarBorder: '#dadce0',
};

const THEME_PRESETS = [
  { id: 'purple', name: 'Purple', sidebar: 'linear-gradient(180deg,#4c1d95,#6d28d9)', accent: '#7c3aed', mode: 'light' },
  { id: 'zenvy', name: 'Zenvy Navy + Gold', sidebar: '#0b1f3a', accent: '#c9a227', mode: 'light' },
  { id: 'teal', name: 'Teal Light', sidebar: '#ffffff', accent: '#0d9488', mode: 'light' },
  { id: 'dark', name: 'Dark', sidebar: '#0f1113', accent: '#c9a227', mode: 'dark' },
  { id: 'custom', name: 'Custom (manual)', sidebar: '#0b1f3a', accent: '#c9a227', mode: 'light' },
];

const PRESET_THEMES = {
  zenvy: {
    preset: 'zenvy',
    sidebar: '#0b1f3a',
    sidebarText: '#ffffff',
    sidebarMuted: '#b9c4d6',
    ...DARK_SIDEBAR_NAV,
    accent: '#c9a227',
    mode: 'light',
    ...LIGHT,
  },
  purple: {
    preset: 'purple',
    sidebar: 'linear-gradient(180deg,#4c1d95,#6d28d9)',
    sidebarText: '#ffffff',
    sidebarMuted: '#d8b4fe',
    ...DARK_SIDEBAR_NAV,
    accent: '#7c3aed',
    mode: 'light',
    bg: '#f5f3ff',
    surface: '#ffffff',
    ink: '#1e1b2e',
    inkSoft: '#3c3a4d',
    muted: '#6b6880',
    line: '#ddd6fe',
    lineSoft: '#ede9fe',
    hover: '#ede9fe',
  },
  teal: {
    preset: 'teal',
    sidebar: '#ffffff',
    sidebarText: '#202124',
    sidebarMuted: '#5f6368',
    ...LIGHT_SIDEBAR_NAV,
    accent: '#0d9488',
    mode: 'light',
    ...LIGHT,
  },
  dark: {
    preset: 'dark',
    sidebar: '#0f1113',
    sidebarText: '#e8eaed',
    sidebarMuted: '#9aa0a6',
    ...DARK_SIDEBAR_NAV,
    accent: '#c9a227',
    mode: 'dark',
    ...DARK,
  },
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/**
 * Relative luminance (WCAG) of a #rrggbb colour, 0 (black) to 1 (white).
 * Returns null when the value is not a 6-digit hex colour (e.g. a CSS
 * gradient) — callers treat that as "cannot tell", not as an error.
 */
function relativeLuminance(hex) {
  if (typeof hex !== 'string' || !HEX_COLOR.test(hex.trim())) return null;
  const h = hex.trim();
  const channels = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/**
 * Sidebar text / nav colours derived from the sidebar colour's luminance.
 * Dark sidebar (or an unparseable value — gradients are dark here) ->
 * white text + white rgba overlays; light sidebar -> dark text + dark
 * rgba overlays.
 */
function sidebarDerived(sidebar) {
  const lum = relativeLuminance(sidebar);
  if (lum === null || lum < 0.5) {
    return { sidebarText: '#ffffff', sidebarMuted: '#b9c4d6', ...DARK_SIDEBAR_NAV };
  }
  return {
    sidebarText: '#202124',
    sidebarMuted: '#5f6368',
    sidebarHover: 'rgba(0,0,0,.06)',
    sidebarActive: 'rgba(0,0,0,.09)',
    sidebarBorder: '#dadce0',
  };
}

function resolveTheme(input) {
  const src = input && typeof input === 'object' ? input : {};
  // 'custom' is a valid preset id but has no fixed theme (it is resolved
  // from the stored values below), so it is not in PRESET_THEMES.
  const preset = typeof src.preset === 'string'
    && (src.preset === 'custom' || Object.prototype.hasOwnProperty.call(PRESET_THEMES, src.preset))
    ? src.preset
    : 'purple';
  if (preset !== 'custom') {
    return { ...PRESET_THEMES[preset] };
  }
  const mode = src.mode === 'dark' ? 'dark' : 'light';
  const sidebar = typeof src.sidebar === 'string' && HEX_COLOR.test(src.sidebar.trim())
    ? src.sidebar.trim()
    : '#0b1f3a';
  const accent = typeof src.accent === 'string' && HEX_COLOR.test(src.accent.trim())
    ? src.accent.trim()
    : '#c9a227';
  return {
    preset: 'custom',
    sidebar,
    ...sidebarDerived(sidebar),
    accent,
    mode,
    ...(mode === 'dark' ? DARK : LIGHT),
  };
}

module.exports = { THEME_PRESETS, PRESET_THEMES, resolveTheme, relativeLuminance };
