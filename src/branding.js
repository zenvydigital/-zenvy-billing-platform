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
 *     themePreset defaults to 'purple'; themeSidebar / themeAccent /
 *     themeMode are null until the clinic sets a custom theme. theme
 *     is the fully resolved theme (see src/themes.js) and themes is
 *     the picker list. The logo / cover data URLs are only ever handed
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

const { THEME_PRESETS, resolveTheme } = require('./themes');

const POWERED_BY = 'Powered by Zenvy Digitals';

function brandingFor(clinicRow) {
  if (!clinicRow) {
    return {
      name: '', tagline: null, accentColor: null, hasLogo: false, logoDataUrl: null,
      themePreset: 'purple', themeSidebar: null, themeAccent: null, themeMode: null,
      hasCover: false, coverDataUrl: null, theme: resolveTheme({}), themes: THEME_PRESETS,
    };
  }
  const logoDataUrl = clinicRow.logo_data || null;
  const coverDataUrl = clinicRow.cover_data || null;
  const themePreset = clinicRow.theme_preset || 'purple';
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
    themes: THEME_PRESETS,
  };
}

function poweredByLine() {
  return POWERED_BY;
}

module.exports = { brandingFor, poweredByLine };
