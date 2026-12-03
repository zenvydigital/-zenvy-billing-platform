'use strict';

/**
 * Clinic branding helpers (white-label).
 *
 * A clinic brands the software as its own — its name, tagline, accent
 * colour and logo — while Zenvy stays honestly credited with a small
 * "Powered by Zenvy Digitals" line. The credit is a small footer line,
 * never hidden, never the other way round.
 *
 *   brandingFor(clinicRow) — maps a clinics table row (snake_case
 *     columns) to the public branding shape the API returns and the
 *     frontend renders:
 *       { name, tagline, accentColor, hasLogo, logoDataUrl,
 *         themePreset, themeSidebar, themeAccent, themeMode,
 *         hasCover, coverDataUrl, theme, themes }
 *     tagline / accentColor / logoDataUrl / coverDataUrl are null when
 *     unset; hasLogo / hasCover are false when nothing is stored.
 *     themePreset defaults to 'light'; themeSidebar / themeAccent /
 *     themeMode are stored but unused since Pass 14 removed the Custom
 *     preset. theme is the fully resolved theme (see src/themes.js)
 *     and themes is the picker list. The logo / cover data URLs are only ever handed
 *     to the owning clinic (the GET /branding endpoint is clinic-scoped
 *     via loadClinic) — never to another clinic.
 *   poweredByLine() — the exact credit string, "Powered by Zenvy
 *     Digitals".
 *
 * Coordinator wiring hooks (NOT done here — this file must not be
 * edited into the email/report code by this workstream):
 *   - src/digest.js and src/trial-emails.js: the coordinator calls
 *     brandingFor(clinicRow) and uses branding.name / branding.tagline /
 *     branding.accentColor in the email header, plus poweredByLine()
 *     in the footer.
 *   - Report and Clinic Portal headers: same helper; the header shows
 *     the clinic logo (branding.logoDataUrl) + name, with the accent
 *     colour applied through the --clinic-accent CSS variable.
 *   - The login page keeps the Zenvy brand: pre-auth the app cannot
 *     know which clinic is signing in, so per-clinic login branding
 *     is not faked.
 */

const { resolveTheme } = require('./themes');

const POWERED_BY = 'Powered by Zenvy Digitals';

// Pass 14 (Google colours): the theme system is exactly two modes —
// 'light' (Google Day) and 'dark' (Google Night). The old presets
// (zenvy, purple, teal, custom) are gone. This is the picker list the
// frontend renders, in the same { id, name, sidebar, accent, mode }
// shape the old preset list had (sidebar / accent are the swatch
// colours; mode matches the id). src/themes.js is the other half of
// this — resolveTheme() must know 'light' / 'dark' too.
const GOOGLE_THEMES = [
  { id: 'light', name: 'Light', sidebar: '#ffffff', accent: '#1a73e8', mode: 'light' },
  { id: 'dark', name: 'Dark', sidebar: '#202124', accent: '#8ab4f8', mode: 'dark' },
];

function brandingFor(clinicRow) {
  if (!clinicRow) {
    return {
      name: '', tagline: null, accentColor: null, hasLogo: false, logoDataUrl: null,
      themePreset: 'light', themeSidebar: null, themeAccent: null, themeMode: null,
      hasCover: false, coverDataUrl: null, theme: resolveTheme({}), themes: GOOGLE_THEMES,
    };
  }
  const logoDataUrl = clinicRow.logo_data || null;
  const coverDataUrl = clinicRow.cover_data || null;
  const themePreset = clinicRow.theme_preset || 'light';
  const themeSidebar = clinicRow.theme_sidebar || null;
  const themeAccent = clinicRow.theme_accent || null;
  const themeMode = clinicRow.theme_mode || null;
  return {
    name: clinicRow.name || '',
    tagline: clinicRow.tagline || null,
    accentColor: clinicRow.accent_color || null,
    hasLogo: logoDataUrl !== null,
    logoDataUrl,
    themePreset,
    themeSidebar,
    themeAccent,
    themeMode,
    hasCover: coverDataUrl !== null,
    coverDataUrl,
    theme: resolveTheme({ preset: themePreset, sidebar: themeSidebar, accent: themeAccent, mode: themeMode }),
    themes: GOOGLE_THEMES,
  };
}

function poweredByLine() {
  return POWERED_BY;
}

module.exports = { brandingFor, poweredByLine };
