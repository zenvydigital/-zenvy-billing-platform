'use strict';

/**
 * Theme modes — single source of truth for the Pass 14 Google-colours look.
 *
 * Pass 14: exactly TWO modes, no presets, no custom/manual colours.
 *   light "Day"   — Google Light: white background, #f8f9fa surfaces,
 *                   Google blue #1a73e8 primary.
 *   dark  "Night" — Google Dark: #202124 background, #303134 surfaces,
 *                   light Google blue #8ab4f8 primary.
 * The Zenvy logo (navy Z + gold arrow) STAYS as the brand mark; it is
 * not a theme colour — the frontend picks the logo variant (navy
 * public/logo.png in light mode, white public/logo-light.png in dark
 * mode) by the resolved mode, never by a theme preset.
 *
 *   THEME_PRESETS — the picker list: [{ id, name, sidebar, accent, mode }].
 *     Exactly two entries: 'light' and 'dark'.
 *   resolveTheme({ preset }) — the fully resolved theme the frontend
 *     renders. It returns EXACTLY these fields, no more, no less:
 *       { preset, sidebar, sidebarText, sidebarMuted, sidebarHover,
 *         sidebarActive, sidebarBorder, accent, mode,
 *         bg, surface, ink, inkSoft, muted, line, lineSoft, hover }
 *
 *   sidebarHover / sidebarActive — hover and active nav backgrounds for
 *     the sidebar (a blue tint on the white light sidebar; white rgba
 *     overlays on the dark sidebar). sidebarBorder — the sidebar's
 *     right-edge border colour. lineSoft / hover — the page's soft
 *     border and hover grey.
 *
 * resolveTheme never throws for missing / partial input: any unknown,
 * missing or legacy preset id resolves as 'light'.
 */

const LIGHT = {
  bg: '#ffffff',
  surface: '#f8f9fa',
  ink: '#202124',
  inkSoft: '#3c4043',
  muted: '#5f6368',
  line: '#dadce0',
  lineSoft: '#e8eaed',
  hover: '#f1f3f4',
};

const DARK = {
  bg: '#202124',
  surface: '#303134',
  ink: '#e8eaed',
  inkSoft: '#c8cdd2',
  muted: '#9aa0a6',
  line: '#5f6368',
  lineSoft: '#3c4043',
  hover: '#35363a',
};

// White rgba overlays for the dark sidebar.
const DARK_SIDEBAR_NAV = {
  sidebarHover: 'rgba(255,255,255,.08)',
  sidebarActive: 'rgba(255,255,255,.13)',
  sidebarBorder: '#5f6368',
};
const LIGHT_SIDEBAR_NAV = {
  sidebarHover: '#f1f3f4',
  sidebarActive: '#e8f0fe',
  sidebarBorder: '#dadce0',
};

const THEME_PRESETS = [
  { id: 'light', name: 'Day', sidebar: '#ffffff', accent: '#1a73e8', mode: 'light' },
  { id: 'dark', name: 'Night', sidebar: '#303134', accent: '#8ab4f8', mode: 'dark' },
];

const PRESET_THEMES = {
  light: {
    preset: 'light',
    sidebar: '#ffffff',
    sidebarText: '#202124',
    sidebarMuted: '#5f6368',
    ...LIGHT_SIDEBAR_NAV,
    accent: '#1a73e8',
    mode: 'light',
    ...LIGHT,
  },
  dark: {
    preset: 'dark',
    sidebar: '#303134',
    sidebarText: '#e8eaed',
    sidebarMuted: '#9aa0a6',
    ...DARK_SIDEBAR_NAV,
    accent: '#8ab4f8',
    mode: 'dark',
    ...DARK,
  },
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/**
 * Relative luminance (WCAG) of a #rrggbb colour, 0 (black) to 1 (white).
 * Returns null when the value is not a 6-digit hex colour — callers
 * treat that as "cannot tell", not as an error.
 */
function relativeLuminance(hex) {
  if (typeof hex !== 'string' || !HEX_COLOR.test(hex.trim())) return null;
  const h = hex.trim();
  const channels = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function resolveTheme(input) {
  const src = input && typeof input === 'object' ? input : {};
  // Only 'light' and 'dark' exist. Anything else — missing, unknown,
  // or a legacy preset id — falls back to 'light'.
  const preset = src.preset === 'dark' ? 'dark' : 'light';
  return { ...PRESET_THEMES[preset] };
}

module.exports = { THEME_PRESETS, PRESET_THEMES, resolveTheme, relativeLuminance };
