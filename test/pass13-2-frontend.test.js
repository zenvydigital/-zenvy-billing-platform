'use strict';

/**
 * Pass 13.2 verification test — frontend.
 *
 * Covers (static source checks, no server):
 *   - light is the default theme (THEME_PRESETS order, resolveTheme
 *     fallback, branding default, picker names the modes Day / Night).
 *   - header bar (.dash-head white bar, logo + BIG name + location +
 *     slim meta), banner overlay + real BAA pill, stat accent bars +
 *     denials sub-line, checklist "N/5 completed" pill + sub-lines.
 *   - Day/Night contrast, computed from the theme tokens (not
 *     eyeballed): --ink vs --surface >= 4.5:1 in both modes;
 *     --primary (graphics: icons, bars, links) >= 3:1 in both modes;
 *     --amber-ink text >= 4.5:1 on the surface in both modes
 *     (--amber itself is a fill, NOT for text — 1.93:1 on white).
 *   - mobile alert wrapping (.alert-item wraps, tail drops to its own
 *     line at <=640px), short sim banner at <=480px.
 *   - Automation tab hidden for clinic users (API already 403s them —
 *     the tab is the only way in, so hiding it is a UI fix, not a
 *     security fix); owner menu items exactly "Edit profile" /
 *     "Settings" / "Sign out"; sidebar user chip opens the same menu.
 *   - PWA card trimmed while VAPID is unconfigured; "Watch Agent"
 *     copy gone; cover uses object-fit: contain + square/small
 *     warning; Integrations duplication fixed; "Zenvy owner" column
 *     widened; Audit Log DETAIL is human-readable, never raw JSON.
 *   - B8a render-generation guard (a slow first render cannot
 *     overwrite a later tab click); B8c AR Audit progress indicator;
 *     B8b upload toasts fire AFTER the re-render.
 *   - floating agent (button + panel on every screen, one shared
 *     conversation) and FREE voice only (feature-detected mic +
 *     read-aloud, never a dead button; no "Call now" / dial UI).
 *
 * Plus REAL EXECUTING render tests (B1): the app boots against
 * pg-mem with real sample data, and EVERY sidebar tab's render
 * function is actually executed in a vm sandbox with a stub DOM and
 * a fetch stub that talks to the real server — asserting no throw
 * and no "Could not load this page" text. String-matching alone
 * missed the CPTS crash; this cannot.
 *
 * Run with: node test/pass13-2-frontend.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass13-2-frontend';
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
const agentJs = fs.readFileSync(path.join(root, 'public', 'agent.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const brandingJs = fs.readFileSync(path.join(root, 'public', 'screens', 'branding.js'), 'utf8');
const themesJs = fs.readFileSync(path.join(root, 'src', 'themes.js'), 'utf8');
const agentSrc = fs.readFileSync(path.join(root, 'src', 'agent.js'), 'utf8');

/* --- contrast helpers (computed, not eyeballed) ---------------------- */
function hexToRgb(h) {
  const m = h.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  let v = m[1];
  if (v.length === 3) v = [...v].map((c) => c + c).join('');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}
function lum(rgb) {
  const f = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
}
function ratio(fg, bg) {
  const a = lum(hexToRgb(fg)), b = lum(hexToRgb(bg));
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}
/** Declarations of a [data-theme="x"] block (or :root) from style.css. */
function themeVars(cssText, theme) {
  const sel = theme === 'root' ? ':root' : `\\[data-theme="${theme}"\\]`;
  const m = cssText.match(new RegExp(`${sel}\\s*\\{([^}]*)\\}`));
  if (!m) return null;
  const out = {};
  for (const hit of m[1].matchAll(/--([a-z-]+):\s*([^;]+);/g)) out[hit[1]] = hit[2].trim();
  return out;
}

async function main() {
  /* --- light default (Pass 14: Google Day) -------------------------- */
  const themesSrc = fs.readFileSync(path.join(root, 'src', 'themes.js'), 'utf8');
  const presetList = /THEME_PRESETS\s*=\s*\[([\s\S]*?)\];/.exec(themesSrc);
  check('THEME_PRESETS is exactly [light, dark]',
    !!presetList && (presetList[1].match(/id:\s*'([a-z]+)'/g) || []).join(',') === "id: 'light',id: 'dark'");
  check('THEME_PRESETS names the modes Day / Night',
    !!presetList && presetList[1].includes("name: 'Day'") && presetList[1].includes("name: 'Night'"));
  check('resolveTheme falls back to light', /resolveTheme[\s\S]{0,400}light/.test(themesSrc));
  const brandingSrc = fs.readFileSync(path.join(root, 'src', 'branding.js'), 'utf8');
  check('branding default preset is light',
    brandingSrc.includes("themePreset = clinicRow.theme_preset || 'light'")
    && brandingSrc.includes("themePreset: 'light'"));
  const googleList = /GOOGLE_THEMES\s*=\s*\[([\s\S]*?)\];/.exec(brandingSrc);
  check('branding picker list is exactly light/dark',
    !!googleList && (googleList[1].match(/id:\s*'([a-z]+)'/g) || []).join(',') === "id: 'light',id: 'dark'");
  check('frontend applyTheme falls back to light', /applyTheme[\s\S]{0,800}light/.test(appJs));
  check('picker names the modes Day / Night in the UI',
    themesJs.includes("name: 'Day'") && themesJs.includes("name: 'Night'")
    && brandingJs.includes('Day (light) or Night (dark)'));
  check('migration 024 file exists and is pure SQL', fs.existsSync(path.join(root, 'db', 'migrations', '024_google_themes.sql')));
  const mig024 = fs.readFileSync(path.join(root, 'db', 'migrations', '024_google_themes.sql'), 'utf8');
  check('migration 024 sets the light default + moves non-dark rows to light',
    mig024.includes("ALTER TABLE clinics ALTER COLUMN theme_preset SET DEFAULT 'light'")
    && mig024.includes("UPDATE clinics SET theme_preset = 'light' WHERE theme_preset <> 'dark'"));
  check('migration 024 says it supersedes 023 (Purple default)',
    /supersede/i.test(mig024) && mig024.includes('023'));
  // NOTE: the Pass 13.2 migrations-only deliverable file
  // (your_files/pass13-2-migrations-only.sql) still carries the 023
  // Purple statements — it is a user-facing deliverable, not a test
  // file, so it is NOT asserted here; the Pass 14 coordinator owns
  // updating or withdrawing it.
  const allMig = fs.readFileSync(path.join(root, 'db', 'all-migrations.sql'), 'utf8');
  check('all-migrations.sql carries the 024 section', allMig.includes('024_google_themes.sql'));

  /* --- header bar / banner / stats / checklist (items 2-5) ---------- */
  check('dash-head is a full-width header bar, not a card', /\.dash-head\s*\{[^}]*background:\s*var\(--surface\)/.test(css) && appJs.includes('class="dash-head"'));
  check('header bar shows logo + BIG name + location + meta', appJs.includes('clinic-name') && appJs.includes('clinic-location') && appJs.includes('clinic-meta'));
  check('banner overlay shows name + location and a real BAA pill', appJs.includes('cover-title') && appJs.includes('BAA signed') && appJs.includes('BAA not signed') && !/cover-title[\s\S]{0,200}Licensed/.test(appJs));
  check('banner never invents Licensed/Active', /const baaPill = c\.baa_signed \? 'BAA signed' : 'BAA not signed';/.test(appJs));
  check('stat cards have a left accent bar', css.includes('.stat {') && /border-left:\s*3px solid var\(--primary\)/.test(css));
  check('denials stat sub-line is Needs review / All clear', appJs.includes("'Needs review'") && appJs.includes("'All clear'"));
  check('checklist always renders with an N/5 completed pill', appJs.includes('completed') && appJs.includes('Quick-Start'));
  check('checklist steps carry real sub-descriptions', appJs.includes("'Not signed yet'") && appJs.includes('No payments yet'));

  /* --- contrast tokens, computed (item 7 + follow-up 4 defect 2) ---- */
  // Pass 14: exactly two modes — Day is :root, Night is
  // [data-theme="dark"]. No other theme block exists.
  check('.stat.hero .n uses theme-aware ink, never var(--navy)', /\.stat\.hero\s+\.n\s*\{\s*color:\s*var\(--ink\)/.test(css));
  check('no dead preset theme block survives in the CSS',
    !/\[data-theme="(purple|teal|zenvy|custom)"\]/.test(css));
  const dayVars = themeVars(css, 'root');
  const nightVars = themeVars(css, 'dark');
  for (const [label, v] of [['Day', dayVars], ['Night', nightVars]]) {
    check(`${label}: --ink vs --surface >= 4.5:1`, !!v && !!v.ink && !!v.surface && ratio(v.ink, v.surface) >= 4.5);
    check(`${label}: --primary graphics vs --surface >= 3:1`, !!v && !!v.primary && !!v.surface && ratio(v.primary, v.surface) >= 3);
    // --amber-ink: Day was #b06000 (4.41:1 on --surface, 4.34:1 on
    // --amber-bg — under the 4.5:1 bar) and is now #935900 (5.43:1 on
    // --surface, 5.34:1 on --amber-bg). Night clears 4.5:1 on both
    // its backgrounds. The >= 3:1 checks below still hold; the Day
    // branch pins the >= 4.5:1 bar explicitly.
    check(`${label}: --amber-ink text vs --surface >= 3:1`,
      !!v && !!v['amber-ink'] && !!v.surface && ratio(v['amber-ink'], v.surface) >= 3);
    check(`${label}: --amber-ink text vs --amber-bg >= 3:1`,
      !!v && !!v['amber-ink'] && !!v['amber-bg'] && ratio(v['amber-ink'], v['amber-bg']) >= 3);
    if (label === 'Day') {
      check('Day: --amber-ink reads >= 4.5:1 on pure white (the CSS "light surfaces" claim)',
        ratio(v['amber-ink'], '#ffffff') >= 4.5);
      check('Day: --amber-ink reads >= 4.5:1 on --surface and --amber-bg (contrast fix)',
        ratio(v['amber-ink'], v.surface) >= 4.5 && ratio(v['amber-ink'], v['amber-bg']) >= 4.5);
    } else {
      check('Night: --amber-ink reads >= 4.5:1 on --surface and --amber-bg',
        ratio(v['amber-ink'], v.surface) >= 4.5 && ratio(v['amber-ink'], v['amber-bg']) >= 4.5);
    }
    check(`${label}: .pill.sim text (--ink-soft on --line-soft) >= 4.5:1`,
      !!v && !!v['ink-soft'] && !!v['line-soft'] && ratio(v['ink-soft'], v['line-soft']) >= 4.5);
  }
  check('--amber is a fill, not text (reads < 3:1 on white — that is why --amber-ink exists)',
    !!dayVars && !!dayVars.amber && ratio(dayVars.amber, '#ffffff') < 3);

  /* --- mobile overflow (item 8) ------------------------------------- */
  check('.alert-item wraps inside the card', /\.alert-item\s*\{[^}]*flex-wrap:\s*wrap/.test(css));
  check('.alert-tail drops to its own line at <=640px', /@media[^{]*max-width:\s*640px[\s\S]{0,400}\.alert-tail\s*\{[^}]*flex-basis:\s*100%/.test(css));
  check('sim banner has a short one-liner at <=480px', indexHtml.includes('sim-short') && css.includes('.sim-short'));

  /* --- owner menu (item 1, refined) --------------------------------- */
  check('whoBox is a button opening the menu', indexHtml.includes('<button id="whoBox"'));
  check('menu items are exactly Edit profile / Settings / Sign out',
    indexHtml.includes('>Edit profile<') && indexHtml.includes('>Settings<') && indexHtml.includes('>Sign out<')
    && !indexHtml.includes('>My profile<') && !indexHtml.includes('>Appearance & theme<'));
  check('no separate top-bar Sign out button remains', !indexHtml.includes('id="logoutBtn"'));
  check('sidebar-bottom user chip exists and opens the same menu', indexHtml.includes('id="sideUserChip"') && appJs.includes('renderUserChip'));
  check('profile card has id="profile" for the menu jump', appJs.includes('id="profile"'));
  check('clinic picker shows only for >1 clinic', appJs.includes('clinics.length <= 1'));

  /* --- automation leak (item 9) ------------------------------------- */
  check('visibleTabs hides automation for non-platform-owners', /if \(k === 'automation'\) return isZenvyOwner\(\)/.test(appJs));
  const automationSrc = fs.readFileSync(path.join(root, 'src', 'routes', 'automation.js'), 'utf8');
  check('automation API refuses clinic users (requireZenvyOwner)', automationSrc.includes('requireZenvyOwner'));

  /* --- PWA card (item 10) ------------------------------------------- */
  check('PWA card emits no push-status line while VAPID is unconfigured',
    /else if \(!s\.vapidConfigured\) alerts = ''/.test(appJs));
  check('renderPwaCard hides the whole card only when nothing remains in it',
    appJs.includes("card.classList.toggle('hidden', slot.innerHTML.trim() === '' && !hasOther)"));
  check('no VAPID keys are set in the app', !/VAPID_PUBLIC_KEY\s*=\s*['"][A-Za-z0-9]/.test(appJs));

  /* --- copy fix (item 11) ------------------------------------------- */
  check('"Watch Agent" wording is gone from the app', !appJs.includes('Watch Agent') && !agentSrc.includes('Watch Agent'));
  check('watch audit text is plain words', fs.readFileSync(path.join(root, 'src', 'routes', 'clinics.js'), 'utf8').includes('Checked for new denials'));

  /* --- cover fit (follow-up 4, defect 1) ---------------------------- */
  check('cover banner uses object-fit: contain, centred', /\.cover-banner img\s*\{[^}]*object-fit:\s*contain/.test(css));
  check('BAA pill stays dark-on-white inside the fallback banner (not the white fallback-span text)',
    /\.cover-banner\.fallback span\.cover-baa\s*\{[^}]*color:\s*#202124/.test(css));
  check('cover preview in Settings uses contain too', /\.cover-preview\s*\{[^}]*object-fit:\s*contain/.test(css));
  check('cover upload warns on square/small images', brandingJs.includes('That image is square') && brandingJs.includes('That image is small'));
  check('cover upload hint names the best shape', brandingJs.includes('wide banner photo') && brandingJs.includes('1600'));

  /* --- B7 ------------------------------------------------------------ */
  check('B7a: Integrations sentence is not duplicated in the paragraph',
    !appJs.includes('<strong>Until a live connection exists, the working path is file upload:</strong>'));
  check('B7b: Zenvy-owner column has a label and a min-width', appJs.includes('>Zenvy owner</th>') && appJs.includes('min-width:160px'));
  check('B7c: Audit Log DETAIL is human-readable, never raw JSON', appJs.includes('auditDetailText') && !appJs.includes('JSON.stringify(a.detail'));

  /* --- B8a / B8b / B8c ----------------------------------------------- */
  check('B8a: renderTab has a generation guard against stale renders', appJs.includes('renderSeq') && appJs.includes('if (seq !== renderSeq) return;'));
  check('B8c: AR Audit has a progress indicator element', appJs.includes('id="arAuditProgress"') && appJs.includes('Running your AR audit'));
  check('B8b: logo toast fires AFTER the re-render', /await renderTab\(\);\s*\n\s*toast\('Logo uploaded\.'\)/.test(brandingJs));
  check('B8b: cover toast fires AFTER the re-render', /await renderTab\(\);\s*\n\s*toast\('Cover photo uploaded\.'\)/.test(brandingJs));
  check('B8b: photo toast fires AFTER the re-render', /await renderTab\(\);\s*\n\s*toast\('Profile photo updated\.'\)/.test(appJs));
  check('theme switch has a generation guard (rapid double-click keeps the newest theme)',
    brandingJs.includes('brandThemeSeq') && brandingJs.includes('if (mySeq !== brandThemeSeq) return;'));

  /* --- B2 hardening -------------------------------------------------- */
  check('B2: demo-remove buttons are two-step armed', appJs.includes('armButton') && appJs.includes('Click again to remove sample data') && appJs.includes('Click again to remove ALL demo data'));
  check('B2: demo-remove still asks for confirm()', appJs.includes("confirm('Remove all sample data from this clinic? Your real data stays.')"));

  /* --- floating agent + voice (follow-up 5) -------------------------- */
  check('floating agent button exists on every screen (index.html)', indexHtml.includes('id="agentFab"'));
  check('floating agent panel exists with log + input + close', indexHtml.includes('id="agentFloat"') && indexHtml.includes('id="agentFloatLog"') && indexHtml.includes('id="agentFloatInput"') && indexHtml.includes('id="agentFloatClose"'));
  check('floating agent starts hidden until sign-in', indexHtml.includes('id="agentFab" class="agent-fab hidden"'));
  check('showApp reveals the FAB and wires it; showLogin hides it', appJs.includes("document.getElementById('agentFab').classList.remove('hidden')") && appJs.includes("document.getElementById('agentFab').classList.add('hidden')"));
  check('agent shares one chat history between tab + float (agentReplayChatLog)', agentJs.includes('agentReplayChatLog') && agentJs.includes("document.getElementById('agentFloatLog')"));
  check('mic button is feature-detected (SpeechRecognition)', agentJs.includes('agentMicSupported') && agentJs.includes('window.SpeechRecognition || window.webkitSpeechRecognition'));
  check('read-aloud is feature-detected (speechSynthesis)', agentJs.includes('agentSpeechSupported') && agentJs.includes('window.speechSynthesis'));
  check('mic + read-aloud buttons start hidden in the markup',
    agentJs.includes('id="agentChatMic"') && agentJs.includes('id="agentChatReadAloud"')
    && indexHtml.includes('id="agentFloatMic"') && indexHtml.includes('id="agentFloatReadAloud"')
    && agentJs.includes('class="btn ghost hidden" id="agentChatMic"')
    && indexHtml.includes('class="btn ghost small hidden" id="agentFloatMic"'));
  check('no "Call now" / dial UI anywhere in the agent UI',
    agentJs.split('\n').every((l) => !l.includes('Call now') || l.trim().startsWith('*') || l.trim().startsWith('//'))
    && !indexHtml.includes('Call now') && !/data-action="call/.test(agentJs));
  check('prepare-call chip is a script, never a call', agentJs.includes('Prepare a call') && agentJs.includes('you make the call'));
  check('agent panel has quick-action chips for all 7 actions', agentJs.includes('agentQuickChipsHtml') && (agentJs.match(/'prepare-call'/g) || []).length >= 2);
  check('agent answers render tables + follow-up chips', agentJs.includes('agentChatTableHtml') && agentJs.includes('followUps'));
  check('agent shows a typing indicator while answering', agentJs.includes('agentShowTyping') && agentJs.includes('typing-dots'));
  check('agent task polling is 1s while running (was 3s)', agentJs.includes('setInterval(agentLoadTasks, 1000)') && !agentJs.includes('setInterval(agentLoadTasks, 3000)'));
  check('agent task items show live step progress', agentJs.includes('task-progress') && agentJs.includes('now:'));

  /* --- pool + CPTS (B1 / pool) --------------------------------------- */
  const dbSrc = fs.readFileSync(path.join(root, 'src', 'db.js'), 'utf8');
  check('poolConfig is exported for tests', dbSrc.includes('poolConfig'));
  const { poolConfig } = require('../src/db');
  check('pool max is capped well below the Supabase pool_size of 15', poolConfig.max <= 2);
  check('pool idle timeout is short (no leaked connections)', poolConfig.idleTimeoutMillis <= 10000);
  check('pool connection timeout is short', poolConfig.connectionTimeoutMillis <= 5000);
  check('CPTS is defined in app.js with all 8 ABA codes', /const CPTS = \['97151', '97152', '97153', '97154', '97155', '97156', '97157', '97158'\];/.test(appJs));

  /* --- TABS count clarification -------------------------------------- */
  const tabsBlock = appJs.match(/const TABS = \[([\s\S]*?)\];/);
  check('TABS list is present in app.js', !!tabsBlock);
  const tabKeys = [...tabsBlock[1].matchAll(/\['([a-z0-9-]+)',/g)].map((m) => m[1]);
  check('TABS array has 36 entries (35 + Pass 24 Vault; the browser saw 33 buttons because costs is owner-only — ai-support is owner-only too)', tabKeys.length === 36);

  /* --- vm render harness (B1, real execution) ------------------------ */
  await vmRenderTests(tabKeys);
  console.log(`\nPASS13-2-FRONTEND: ${passed} checks passed`);
}

module.exports = { main };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });

/* ------------------------------------------------------------------ */
/* vm render harness (B1) — REAL execution of every tab render.        */
/* The app boots against pg-mem with real sample data; the frontend    */
/* sources run in a vm sandbox with a stub DOM, and the fetch stub     */
/* talks to the REAL server, so every render function executes its     */
/* template literals against real data shapes. A missing constant     */
/* (the CPTS crash) throws here — string-matching cannot catch it.     */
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

async function vmRenderTests(tabKeys) {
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
  const { loadClinicSampleData } = require('../src/sample-data');
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = global.fetch;
  const q = async (sql, params) => (await memPool.query(sql, params)).rows;
  try {
    // --- users -------------------------------------------------------
    let r = await realFetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('vm: bootstrap owner created', r.status === 201);
    r = await realFetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@zenvydigitals.online', password: 'password123' }),
    });
    check('vm: bootstrap owner login works', r.status === 200);
    const ownerCookie = r.headers.get('set-cookie').split(';')[0];
    const ownerUser = (await q("SELECT * FROM users WHERE email = 'owner@zenvydigitals.online'"))[0];
    r = await realFetch(base + '/api/clinics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ name: 'Render Clinic', city: 'Columbus', state: 'OH' }),
    });
    check('vm: clinic created', r.status === 201);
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
    check('vm: clinic owner login works', r.status === 200);
    const clinicCookie = r.headers.get('set-cookie').split(';')[0];
    const clinicUser = (await q("SELECT * FROM users WHERE email = 'clinic-owner@example.com'"))[0];
    const clinic = (await q('SELECT * FROM clinics WHERE id = $1', [clinicId]))[0];
    await loadClinicSampleData((t, p) => memPool.query(t, p), clinicId);
    const seeded = (await q('SELECT count(*)::int AS n FROM claims WHERE clinic_id = $1', [clinicId]))[0].n;
    check('vm: sample data loaded (claims present)', seeded > 0);

    // --- sandbox -----------------------------------------------------
    const els = {};
    const elFor = (id) => { if (!els[id]) els[id] = makeEl(); return els[id]; };
    for (const id of ['agentChatMic', 'agentFloatMic', 'agentChatReadAloud', 'agentFloatReadAloud']) elFor(id).classList.add('hidden');
    const documentStub = {
      getElementById: (id) => elFor(id),
      querySelector: (sel) => {
        if (sel === '#toast') return elFor('toast');
        if (sel === '#tabContent') return elFor('tabContent');
        if (sel === '#tabs') return elFor('tabs');
        if (sel === '#whoBox') return elFor('whoBox');
        // These ids exist in the real DOM (index.html or rendered tab
        // HTML); the stub hands back a dedicated element for each.
        if (['#appView', '#authView', '#clinicPicker', '#clinicSelect',
          '#arAuditErr', '#csvDoImport', '#csvPreview', '#ediResult',
          '#eraAutoResult', '#eraPreview', '#feeErr', '#flErr', '#prErr'].includes(sel)) {
          return elFor(sel.slice(1));
        }
        // Everything else (notably '#view', which the screen fragments
        // check for) does NOT exist in the real app DOM — return null
        // like a real querySelector, so the fragments return their HTML
        // string instead of rendering into a phantom element.
        return null;
      },
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => makeEl(),
      documentElement: { dataset: {}, style: { setProperty() {} } },
      body: makeEl(),
    };
    let currentCookie = '';
    let dashboardDelayMs = 0;
    const fetchStub = async (url, opts = {}) => {
      const u = String(url);
      if (dashboardDelayMs && u.includes('/dashboard')) await new Promise((res) => setTimeout(res, dashboardDelayMs));
      const res = await realFetch(base + u, {
        method: opts.method || 'GET',
        headers: { 'Content-Type': 'application/json', ...(currentCookie ? { Cookie: currentCookie } : {}) },
        body: opts.body,
      });
      const data = await res.json().catch(() => ({}));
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
    const files = [
      'public/app.js', 'public/agent.js',
      'public/screens/credentialing.js', 'public/screens/analytics.js',
      'public/screens/era-auto.js', 'public/screens/batch-eligibility.js',
      'public/screens/copay.js', 'public/screens/locations.js',
      'public/screens/branding.js', 'public/screens/self-service-integrations.js',
      'public/screens/aging.js', 'public/screens/timesheet.js',
    ];
    const combined = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n;\n')
      + '\n;globalThis.__test = { state, TABS, TAB_RENDER, visibleTabs, renderTab, agentAddChat, '
      + 'get agentChatLog() { return agentChatLog; }, initAgentFloat, agentMicSupported, '
      + 'agentSpeechSupported, agentWireMic, agentWireReadAloud, agentLoadTasks, '
      + 'get agentTasks() { return agentTasks; }, auditDetailText, agentQuickChipsHtml, agentSendChat };';
    vm.runInContext(combined, sandbox, { filename: 'pass13-2-vm-bundle.js' });
    check('vm: frontend sources load without throwing', true);
    const T = sandbox.__test;
    const clinicUserObj = { id: clinicUser.id, name: clinicUser.name, email: clinicUser.email, role: 'owner', clinic_id: clinicId };
    const ownerUserObj = { id: ownerUser.id, name: ownerUser.name, email: ownerUser.email, role: 'owner', clinic_id: null };
    const clinicObj = { id: clinic.id, name: clinic.name, city: clinic.city, state: clinic.state, baa_signed: true, subscription_status: 'active', is_demo: false };

    // --- visible-tab counts (role-based) -----------------------------
    T.state.user = clinicUserObj; T.state.clinicId = clinicId;
    // Clinic user: 36 − automation − costs − test-passes − ai-support
    // (all platform-owner-only) = 32. The Vault tab IS visible to a
    // clinic user — it shows that clinic's own compliance records.
    check('vm: clinic user sees 32 sidebar tabs (automation + costs + test-passes + ai-support hidden)', T.visibleTabs().length === 32);
    check('vm: clinic user DOES see the vault tab', T.visibleTabs().some(([k]) => k === 'vault'));
    check('vm: clinic user does NOT see automation or costs', !T.visibleTabs().some(([k]) => k === 'automation' || k === 'costs'));
    check('vm: clinic user does NOT see test-passes', !T.visibleTabs().some(([k]) => k === 'test-passes'));
    check('vm: clinic user does NOT see ai-support', !T.visibleTabs().some(([k]) => k === 'ai-support'));
    T.state.user = ownerUserObj; T.state.clinicId = null;
    // Platform owner: 36 − portal only = 35. subscribe IS shown because
    // isClinicOwner() is role-based (any role 'owner'); portal is the
    // only tab hidden for a user with no clinic. That is the pre-existing
    // gate — this test pins it rather than silently assuming 30.
    check('vm: platform owner sees 35 sidebar tabs (portal hidden)', T.visibleTabs().length === 35);
    check('vm: platform owner does NOT see portal', !T.visibleTabs().some(([k]) => k === 'portal'));

    // --- B1: EVERY tab renders ---------------------------------------
    currentCookie = clinicCookie;
    T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj]; T.state.branding = null;
    for (const key of tabKeys) {
      if (key === 'costs' || key === 'test-passes' || key === 'ai-support') continue; // platform-only endpoints; rendered below with the owner session
      T.state.tab = key; T.state.cache = {};
      let html;
      try {
        html = await T.TAB_RENDER[key]();
      } catch (e) {
        assert.fail(`tab "${key}" render threw: ${e && e.message}`);
      }
      check(`B1: tab "${key}" renders without crashing (clinic session)`,
        typeof html === 'string' && html.length > 50 && !html.includes('Could not load this page'));
    }
    currentCookie = ownerCookie;
    T.state.user = ownerUserObj; T.state.clinicId = null; T.state.clinics = [];
    for (const key of ['costs', 'automation', 'test-passes', 'ai-support']) {
      T.state.tab = key; T.state.cache = {};
      let html;
      try {
        html = await T.TAB_RENDER[key]();
      } catch (e) {
        assert.fail(`tab "${key}" render threw (platform session): ${e && e.message}`);
      }
      check(`B1: tab "${key}" renders without crashing (platform session)`,
        typeof html === 'string' && html.length > 50 && !html.includes('Could not load this page'));
    }

    // --- B8a: stale-render race ---------------------------------------
    currentCookie = clinicCookie;
    T.state.user = clinicUserObj; T.state.clinicId = clinicId; T.state.clinics = [clinicObj];
    dashboardDelayMs = 150;
    T.state.tab = 'dashboard';
    const p1 = T.renderTab();
    T.state.tab = 'settings';
    const p2 = T.renderTab();
    await Promise.all([p1, p2]);
    dashboardDelayMs = 0;
    check('B8a: a slow first render cannot overwrite a later tab click (Settings wins)',
      elFor('tabContent').innerHTML.includes('Clinic settings'));

    // --- floating agent: shared conversation --------------------------
    T.initAgentFloat();
    check('floating agent wires once (FAB marked)', elFor('agentFab').dataset.wired === '1');
    const chatLog = elFor('agentChatLog');
    const floatLog = elFor('agentFloatLog');
    const beforeChat = chatLog.children.length;
    const beforeFloat = floatLog.children.length;
    T.agentAddChat('me', 'floating shared-state probe');
    check('floating agent: one message lands in BOTH logs (shared conversation)',
      chatLog.children.length === beforeChat + 1 && floatLog.children.length === beforeFloat + 1);
    T.agentAddChat('agent', 'probe answer', 'grounded', { tables: [{ title: 'T', headers: ['A'], rows: [['1']] }], followUps: ['What is my total open AR?'] });
    check('floating agent: agent reply with table + follow-up chip renders in both logs',
      chatLog.children.length === beforeChat + 2 && floatLog.children.length === beforeFloat + 2);

    // --- voice feature-detect (node has neither API) ------------------
    check('voice: mic is unsupported here (no SpeechRecognition in node)', T.agentMicSupported() === false);
    check('voice: speech synthesis is unsupported here', T.agentSpeechSupported() === false);
    const micBtn = elFor('agentChatMic');
    T.agentWireMic(micBtn, elFor('agentChatInput'));
    check('voice: mic button stays hidden where speech recognition is unsupported', micBtn.classList.contains('hidden'));
    const raBtn = elFor('agentChatReadAloud');
    T.agentWireReadAloud(raBtn);
    check('voice: read-aloud toggle stays hidden where speechSynthesis is unsupported', raBtn.classList.contains('hidden'));

    // --- B7c: audit detail formatter ----------------------------------
    check('B7c: audit detail renders human-readable text',
      T.auditDetailText({ entity: 'demo', action: 'remove', detail: { scope: 'own-clinic', claims: 4, patients: 3 } }) === 'Sample data removed — 4 claim(s), 3 patient(s)');
    check('B7c: audit detail never contains raw JSON braces',
      !T.auditDetailText({ entity: 'claim', action: 'create', detail: { patient: 'L.M.', cpt_code: '97153' } }).includes('{'));
  } finally {
    server.close();
  }
}
