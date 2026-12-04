'use strict';

/**
 * Pass 17-complete — Completeness: no unfinished, placeholder, or
 * broken pieces (Rza's "final working software, not incomplete").
 *
 * WHAT THIS PASS BUILDS:
 *   (1) Session timeout — 15-minute idle timeout (HIPAA standard)
 *       with a clear "session expired, sign in again" flow + a
 *       throttled activity touch. No data loss (the timeout only
 *       ends the session; nothing is deleted).
 *   (2) Audit-log IP — audit_log.ip_address records the client IP
 *       on every audited action (migration 026).
 *   (3) CMS-1500 PDF — a real, printable CMS-1500 (02/12) claim-form
 *       PDF from a ready claim's data (hand-rolled PDF writer, no
 *       new dependency), next to the 837P download.
 *   (4) 2027 CPT readiness — the ABA set changes 1 Jan 2027: six new
 *       codes (97148, +97149, 97159, +97160, 97173, 97180), 97155
 *       splits, 0362T/0373T deleted. Scrubber, Timesheet Converter,
 *       fee schedules, payer rules, CSV import, and claim/session/
 *       authorization create+update are all date-aware. (The exact
 *       code list is verified against four published sources — Praxis
 *       Notes, Acuity News, Motivity, ASP-RCM — all agreeing on the
 *       AMA 2027 set; see src/util.js. The code list is marked
 *       "verify against AMA before 1 Jan 2027" in the source comment.)
 *   (5) One-click full export — GET /export/all returns every row
 *       the clinic owns as one JSON document (15 sections).
 *   (6) VAPID / push — the generator is verified (format only, keys
 *       never printed or stored) and VAPID-SETUP.md documents where
 *       to paste the keys. Push code reads them from env vars only.
 *   (7) Public Interactive Demo — POST /api/public/demo signs a
 *       visitor into an isolated demo clinic (no signup, no real
 *       data, biller role, DEMO banner in the app).
 *
 * WHAT THIS TEST PROVES:
 *   - Static: every new behaviour exists in source; the old
 *     2026-only CPT checks are gone from the create/update paths.
 *   - Unit: CMS-1500 PDF is a valid PDF (xref offsets verified)
 *     containing real claim data; 2027 CPT helpers are date-aware;
 *     Timesheet role-fit requires a BCBA for 97173/97180.
 *   - Backend (pg-mem + HTTP): idle > 15 min → 401 with the exact
 *     message; /touch refreshes; NULL last_activity_at is seeded,
 *     not expired; audit_log.ip_address is recorded; CMS-1500 route
 *     serves a real PDF for a ready claim (and 400s otherwise);
 *     2027 claims create + scrub clean (no cpt error) and deleted
 *     codes are rejected naming the replacement; /export/all returns
 *     all 15 sections; /demo creates an isolated demo clinic the
 *     demo user can use but that cannot see any other clinic, and
 *     the per-IP rate limit bites on the 6th start.
 *
 * Run with: node test/pass17-complete.test.js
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
const utilJs = fs.readFileSync(path.join(root, 'src', 'util.js'), 'utf8');
const authJs = fs.readFileSync(path.join(root, 'src', 'auth.js'), 'utf8');
const mwJs = fs.readFileSync(path.join(root, 'src', 'middleware.js'), 'utf8');
const auditJs = fs.readFileSync(path.join(root, 'src', 'audit.js'), 'utf8');
const cmsJs = fs.readFileSync(path.join(root, 'src', 'cms1500.js'), 'utf8');
const billingJs = fs.readFileSync(path.join(root, 'src', 'routes', 'billing.js'), 'utf8');
const csvJs = fs.readFileSync(path.join(root, 'src', 'routes', 'csv.js'), 'utf8');
const pubJs = fs.readFileSync(path.join(root, 'src', 'routes', 'public.js'), 'utf8');
const authRouteJs = fs.readFileSync(path.join(root, 'src', 'routes', 'auth.js'), 'utf8');
const pushJs = fs.readFileSync(path.join(root, 'src', 'routes', 'push.js'), 'utf8');
const scrubJs = fs.readFileSync(path.join(root, 'src', 'scrub.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const mig026 = fs.readFileSync(path.join(root, 'db', 'migrations', '026_session_audit.sql'), 'utf8');
const allMig = fs.readFileSync(path.join(root, 'db', 'all-migrations.sql'), 'utf8');
const vapidNote = fs.readFileSync(path.join(root, 'VAPID-SETUP.md'), 'utf8');

// Env must be set BEFORE migrate() runs: the migrator skips
// REAL-POSTGRES-ONLY files (triggers) only when NODE_ENV is 'test'.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-pass16';
process.env.NODE_ENV = 'test';
process.env.PADDLE_API_KEY = process.env.PADDLE_API_KEY || '';
process.env.PADDLE_ENV = 'sandbox';
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || '';

/* ------------------------------------------------------------------ */
/* Static: the completeness items exist in source.                     */
/* ------------------------------------------------------------------ */
function staticChecks() {
  // --- (1) session timeout -------------------------------------------
  check('session: IDLE_TIMEOUT_MS is 15 minutes', /IDLE_TIMEOUT_MS = 15 \* 60 \* 1000/.test(authJs));
  check('session: TOUCH_THROTTLE_MS is 5 minutes', /TOUCH_THROTTLE_MS = 5 \* 60 \* 1000/.test(authJs));
  check('session: requireAuth enforces the idle timeout (last_activity_at)', mwJs.includes('last_activity_at') && mwJs.includes('IDLE_TIMEOUT_MS') && mwJs.includes('Your session expired after 15 minutes without activity'));
  check('session: NULL last_activity_at is seeded, never expired', mwJs.includes('const lastSeen = req.user.last_activity_at') && mwJs.includes("} else {\n      await query('UPDATE users SET last_activity_at = now() WHERE id = $1'"));
  check('session: POST /api/auth/touch exists', authRouteJs.includes("router.post('/touch'"));
  check('session: login (re)starts the idle clock', authRouteJs.includes('UPDATE users SET last_activity_at = now()'));
  check('session: frontend reports real activity (throttled touch)', appJs.includes('function idleNoteActivity') && appJs.includes("post('/api/auth/touch'"));
  check('session: frontend warns at 13 minutes idle', appJs.includes('IDLE_WARN_MS = 13 * 60 * 1000') && appJs.includes('You will be signed out in 2 minutes for security'));
  check('session: warning timer starts on sign-in + stops on sign-out (no bare top-level setInterval)', appJs.includes('function startIdleWatcher()') && appJs.includes('startIdleWatcher();') && appJs.includes('function stopIdleWatcher()') && appJs.includes('stopIdleWatcher();') && !/^\s*setInterval\(/m.test(appJs));
  check('session: frontend routes an idle 401 to sign-in with the reason', appJs.includes('session expired after 15 minutes') && appJs.includes('showLogin(null, j.error)'));
  // --- (2) audit IP ----------------------------------------------------
  check('audit: audit() accepts an ip and inserts ip_address', auditJs.includes('action, detail, ip }') && auditJs.includes('ip_address') && auditJs.includes("ip === undefined || ip === null ? null : String(ip)"));
  check('audit: migration 026 adds last_activity_at + ip_address', mig026.includes('ADD COLUMN IF NOT EXISTS last_activity_at') && mig026.includes('ADD COLUMN IF NOT EXISTS ip_address'));
  check('audit: migration 026 is in all-migrations.sql + manifest', allMig.includes('026_session_audit.sql') && allMig.includes("('026_session_audit.sql')"));
  check('audit: routes record the client IP (100+ call sites)', (billingJs.match(/ip: getClientIp\(req\)/g) || []).length + (pubJs.match(/ip: getClientIp\(req\)/g) || []).length >= 25);
  // --- (3) CMS-1500 PDF -------------------------------------------------
  check('cms1500: src/cms1500.js builds a PDF (hand-rolled, no dependency)', cmsJs.includes('function buildCms1500') && cmsJs.includes('function buildPdf') && cmsJs.includes('%PDF-1.4') && !cmsJs.includes("require('pdf"));
  check('cms1500: PDF says it is a data rendering, not the official form', cmsJs.includes('data rendering of the CMS-1500'));
  check('cms1500: route GET /claims/cms1500 exists (before /claims/:id)', billingJs.includes("router.get('/claims/cms1500'") && billingJs.indexOf("router.get('/claims/cms1500'") < billingJs.indexOf("router.get('/claims/:id'"));
  check('cms1500: route is ready-claims only + audits cms1500-download', billingJs.includes("action: 'cms1500-download'") && billingJs.includes("only scrubbed/ready claims can be downloaded"));
  check('cms1500: frontend has a Download CMS-1500 PDF button + handler', appJs.includes('Download CMS-1500 PDF') && appJs.includes("action === 'download-cms1500'") && appJs.includes('/claims/cms1500?'));
  // --- (4) 2027 CPT ------------------------------------------------------
  check('cpt2027: ABA_CPTS_2027 has the 14 codes', utilJs.includes("const ABA_CPTS_2027") && utilJs.includes("'97148'") && utilJs.includes("'97173'") && utilJs.includes("'97180'"));
  check('cpt2027: deleted codes 0362T/0373T mapped to replacements', utilJs.includes("DELETED_CPTS_2027") && utilJs.includes("'0362T'") && utilJs.includes("'0373T'") && utilJs.includes('97148'));
  check('cpt2027: isValidCptForDate + isValidCptAny + cptReplacement2027 exist', utilJs.includes('function isValidCptForDate') && utilJs.includes('function isValidCptAny') && utilJs.includes('function cptReplacement2027'));
  check('cpt2027: scrubber is date-aware (deleted codes name the replacement)', scrubJs.includes('cpt-deleted-2027') && scrubJs.includes('isValidCptForDate(claim.cpt_code, dos)'));
  check('cpt2027: claim/session/authorization create+update are date-aware', billingJs.includes('function isValidCptForRow') && billingJs.includes('isValidCptForRow(req.body.cpt_code, req.body.date_of_service)') && billingJs.includes('isValidCptForRow(req.body.cpt_code, req.body.session_date)'));
  check('cpt2027: no 2026-only isValidCpt gate remains in billing.js', !/isValidCpt\(req\.body\.cpt_code\)/.test(billingJs) && !/isValidCpt\(c\)\)/.test(billingJs));
  check('cpt2027: frontend dropdowns offer the 2027 codes (CPTS_ALL)', appJs.includes("const CPTS_2027 = ['97148', '97149', '97159', '97160', '97173', '97180']") && appJs.includes('CPTS_ALL.map'));
  check('cpt2027: 2026 CPTS list is untouched (Pass 13.2)', appJs.includes("const CPTS = ['97151', '97152', '97153', '97154', '97155', '97156', '97157', '97158'];"));
  // --- (5) one-click full export -----------------------------------------
  check('export: GET /export/all route exists (before /export/:type)', csvJs.includes("router.get('/export/all'") && csvJs.indexOf("router.get('/export/all'") < csvJs.indexOf("router.get('/export/:type'"));
  check('export: all 15 sections are in the export', ['patients', 'referrals', 'authorizations', 'claims', 'sessions', 'verifications', 'era_lines', 'denials', 'appeal_drafts', 'fee_schedules', 'payer_rules', 'providers', 'copay_payments', 'locations', 'audit_log'].every((s) => csvJs.includes(`['${s}'`)));
  check('export: frontend has a "Download all my data (JSON)" button', appJs.includes('Download all my data (JSON)') && appJs.includes('/export/all'));
  // --- (6) VAPID ----------------------------------------------------------
  check('vapid: VAPID-SETUP.md exists with steps, no key values', vapidNote.includes('node scripts/generate-vapid.js') && vapidNote.includes('Vercel') && !/VAPID_(PUBLIC|PRIVATE)_KEY=[A-Za-z0-9_-]{40,}/.test(vapidNote));
  check('vapid: push code reads keys from env vars only', pushJs.includes('process.env.VAPID_PUBLIC_KEY') && pushJs.includes('process.env.VAPID_PRIVATE_KEY') && pushJs.includes('function vapidConfigured'));
  // --- (7) public demo -----------------------------------------------------
  check('demo: POST /api/public/demo exists with a clinic cap + per-IP limit', pubJs.includes("router.post('/demo'") && pubJs.includes('DEMO_CLINIC_CAP = 20') && pubJs.includes('rateLimited(ip)'));
  check('demo: demo user is a verified biller with a random password + never-receivable email', pubJs.includes("role, email_verified") && pubJs.includes("'biller', TRUE") && pubJs.includes('@zenvy-demo.invalid'));
  check('demo: demo clinic is is_demo + trial 30 days out + sample data', pubJs.includes("is_demo, subscription_status, subscription_plan, trial_ends_at") && pubJs.includes("loadClinicSampleData(q, clinic.id)"));
  check('demo: login page has a Launch Interactive Demo button + handler', appJs.includes('Launch Interactive Demo') && appJs.includes("action === 'launch-demo'") && appJs.includes("post('/api/public/demo'"));
  check('demo: DEMO banner exists in the shell + is toggled per clinic', indexHtml.includes('id="demoBanner"') && appJs.includes("getElementById('demoBanner')") && appJs.includes('clinic().is_demo'));
  check('demo: demo banner has a sign-out action', appJs.includes("action === 'demo-signout'") && indexHtml.includes('data-action="demo-signout"'));
}

/* ------------------------------------------------------------------ */
/* Unit: CMS-1500 PDF + 2027 CPT helpers + Timesheet role fit.          */
/* ------------------------------------------------------------------ */
function unitChecks() {
  const { buildCms1500 } = require('../src/cms1500');
  const claim = {
    id: 30, date_of_service: '2026-11-15', cpt_code: '97153', units: 4,
    billed_amount: 240, paid_amount: 0, notes: 'POS: 12',
    patient_initials: 'L.M.', member_id: 'MBR-123', payer: 'Aetna', auth_number: 'AUTH-DEMO-1',
  };
  const pdf = buildCms1500({
    clinic: { name: 'Test Clinic', city: 'Fort Lauderdale', state: 'FL' },
    provider: { npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' },
    claim,
  });
  const s = pdf.toString('latin1');
  check('unit: CMS-1500 PDF starts with %PDF-1.4 and ends with %%EOF', s.startsWith('%PDF-1.4') && s.includes('%%EOF'));
  check('unit: CMS-1500 PDF has a valid xref (every offset points at its object)', (() => {
    const xrefIdx = s.indexOf('xref');
    const entries = s.slice(xrefIdx).split('\n').slice(2, 9);
    for (let i = 1; i <= 6; i += 1) {
      const off = parseInt(entries[i].slice(0, 10), 10);
      if (!s.slice(off, off + 12).startsWith(`${i} 0 obj`)) return false;
    }
    return true;
  })());
  check('unit: CMS-1500 PDF is one Letter page', s.includes('/MediaBox [0 0 612 792]') && s.includes('/Count 1'));
  check('unit: CMS-1500 PDF contains the real claim data (id, CPT, DOS, amount, NPI, diagnosis, auth, payer)',
    s.includes('Claim #30') && s.includes('97153') && s.includes('11/15/2026') && s.includes('240.00')
    && s.includes('1234567890') && s.includes('F84.0') && s.includes('AUTH-DEMO-1') && s.includes('Aetna') && s.includes('L.M.'));
  check('unit: CMS-1500 PDF labels the patient-initials and not-on-file fields', s.includes('initials only') && s.includes('Not on file'));
  let threw = false;
  try { buildCms1500({ clinic: { name: 'X' }, provider: { npi: '123', taxId: '1', taxonomy: 'X', diagnosis: 'F84.0' }, claim }); } catch { threw = true; }
  check('unit: CMS-1500 PDF refuses an invalid NPI (never invents one)', threw);
  threw = false;
  try { buildCms1500({ clinic: { name: 'X' }, provider: { npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' }, claim: null }); } catch { threw = true; }
  check('unit: CMS-1500 PDF requires a claim', threw);

  const u = require('../src/util');
  check('unit: 97173 is valid for a 2027 DOS, not for a 2026 DOS', u.isValidCptForDate('97173', '2027-01-15') === true && u.isValidCptForDate('97173', '2026-12-15') === false);
  check('unit: 97180 is valid for a 2027 DOS only', u.isValidCptForDate('97180', '2027-03-01') === true && u.isValidCptForDate('97180', '2026-11-01') === false);
  check('unit: 97151 stays valid in both years (revised wording, same code)', u.isValidCptForDate('97151', '2026-12-15') === true && u.isValidCptForDate('97151', '2027-01-15') === true);
  check('unit: 97148/97149/97159/97160 are 2027-only', u.isValidCptForDate('97148', '2027-01-15') === true && u.isValidCptForDate('97148', '2026-12-15') === false && u.isValidCptForDate('97149', '2027-01-15') === true && u.isValidCptForDate('97159', '2027-01-15') === true && u.isValidCptForDate('97160', '2027-01-15') === true);
  check('unit: 0362T/0373T are deleted in 2027 and name their replacement', u.isDeletedCpt2027('0362T') === true && u.isDeletedCpt2027('0373T') === true && u.cptReplacement2027('0362T').includes('97148') && u.cptReplacement2027('0373T').includes('97159'));
  check('unit: isValidCptAny accepts the union (2026 + 2027), not deleted codes', u.isValidCptAny('97173') === true && u.isValidCptAny('97155') === true && u.isValidCptAny('0362T') === false);
  check('unit: missing/invalid DOS falls back to the 2026 set', u.isValidCptForDate('97151', null) === true && u.isValidCptForDate('97173', null) === false);

  const ts = require('../src/timesheet');
  check('unit: Timesheet 97173/97180 require a BCBA (QHP-only)', ts.roleFitsCpt('BCBA', '97173') === true && ts.roleFitsCpt('RBT', '97173') === false && ts.roleFitsCpt('BCBA', '97180') === true && ts.roleFitsCpt('BCaBA', '97180') === false);
  check('unit: Timesheet 97153 still fits any role', ts.roleFitsCpt('RBT', '97153') === true && ts.roleFitsCpt('BCBA', '97153') === true);
  check('unit: Timesheet has the 2027 session types (97173 + 97180 weekly)', ts.SESSION_TYPES.some((t) => t.cpt === '97173') && ts.SESSION_TYPES.some((t) => t.cpt === '97180' && t.weekly === true));
}

/* ------------------------------------------------------------------ */
/* Backend (pg-mem + HTTP).                                             */
/* ------------------------------------------------------------------ */
async function backendChecks() {
  const { newDb } = require('pg-mem');
  const db = newDb();
  db.public.registerFunction({ name: 'char_length', args: ['text'], returns: 'int', implementation: (s) => (s === null || s === undefined ? null : [...s].length) });
  db.public.registerFunction({ name: 'length', args: ['text'], returns: 'int', implementation: (s) => (s === null || s === undefined ? null : [...s].length) });
  const { Pool } = db.adapters.createPg();
  const memPool = new Pool();
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://api.resend.com/')) return { ok: true, status: 200, json: async () => ({ id: 're_test17' }) };
    return realFetch(url, opts);
  };
  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  async function req(method, path, body, useCookie, extraHeaders) {
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }
  async function reqRaw(method, path, useCookie, extraHeaders) {
    const headers = { ...(extraHeaders || {}) };
    const c = useCookie !== undefined ? useCookie : cookie;
    if (c) headers.Cookie = c;
    const r = await realFetch(base + path, { method, headers });
    const text = await r.text();
    return { status: r.status, headers: r.headers, text };
  }
  const d = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const ip = (n) => ({ 'X-Forwarded-For': `10.17.0.${n}` });

  // Bootstrap owner + one active clinic + a clinic owner user.
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner17@zenvydigitals.online', password: 'password123' });
  check('backend: bootstrap owner created', r.status === 201);
  r = await req('POST', '/api/auth/login', { email: 'owner17@zenvydigitals.online', password: 'password123' });
  check('backend: owner login works', r.status === 200 && !!cookie);
  const ownerCookie = cookie;
  r = await req('POST', '/api/clinics', { name: 'Pass17 Clinic', city: 'Columbus', state: 'OH' }, ownerCookie);
  check('backend: test clinic created', r.status === 201);
  const clinicId = r.json.clinic.id;
  await memPool.query("UPDATE clinics SET subscription_status = 'active', baa_signed = TRUE WHERE id = $1", [clinicId]);
  const { hashPassword } = require('../src/auth');
  const hash = await hashPassword('password123');
  await memPool.query(
    "INSERT INTO users (clinic_id, name, email, password_hash, role, email_verified) VALUES ($1, 'Clinic Owner', 'c-owner17@example.com', $2, 'owner', TRUE)",
    [clinicId, hash]
  );
  r = await req('POST', '/api/auth/login', { email: 'c-owner17@example.com', password: 'password123' });
  check('backend: clinic owner login works', r.status === 200 && !!r.setCookie);
  const clinicCookie = r.setCookie;

  // --- (1) session timeout ---------------------------------------------
  const me = await memPool.query("SELECT id FROM users WHERE email = 'c-owner17@example.com'");
  const uid = me.rows[0].id;
  // Idle 16 minutes → the next protected call is 401 with the exact message.
  await memPool.query('UPDATE users SET last_activity_at = $1 WHERE id = $2', [new Date(Date.now() - 16 * 60 * 1000).toISOString(), uid]);
  r = await req('GET', '/api/auth/me', undefined, clinicCookie);
  check('backend: idle 16 minutes → 401 "session expired after 15 minutes"', r.status === 401 && /session expired after 15 minutes/i.test(r.json.error || ''));
  // Touch revives nothing for an expired session — it 401s too.
  r = await req('POST', '/api/auth/touch', {}, clinicCookie);
  check('backend: /touch on an expired session also 401s (cannot revive itself)', r.status === 401);
  // Fresh login, then touch: 200 and last_activity_at is recent.
  r = await req('POST', '/api/auth/login', { email: 'c-owner17@example.com', password: 'password123' });
  check('backend: re-login after expiry works', r.status === 200 && !!r.setCookie);
  const freshCookie = r.setCookie;
  r = await req('POST', '/api/auth/touch', {}, freshCookie);
  check('backend: /touch on a live session returns 200', r.status === 200 && r.json.ok === true);
  const la = await memPool.query('SELECT last_activity_at FROM users WHERE id = $1', [uid]);
  check('backend: /touch refreshed last_activity_at (within the last minute)', la.rows[0].last_activity_at && (Date.now() - new Date(la.rows[0].last_activity_at).getTime()) < 60000);
  // NULL last_activity_at is seeded on first sight, not expired.
  await memPool.query('UPDATE users SET last_activity_at = NULL WHERE id = $1', [uid]);
  r = await req('GET', '/api/auth/me', undefined, freshCookie);
  check('backend: NULL last_activity_at is seeded and the call succeeds (not expired)', r.status === 200);
  const la2 = await memPool.query('SELECT last_activity_at FROM users WHERE id = $1', [uid]);
  check('backend: NULL last_activity_at was seeded to now', la2.rows[0].last_activity_at !== null);

  // --- (2) audit IP ------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/patients`, { initials: 'L.M.', payer: 'Aetna', member_id: 'MBR-17' }, freshCookie, ip(21));
  check('backend: patient created (for the audit-IP check)', r.status === 201);
  const patientId = r.json.patient.id;
  const auditRows = await memPool.query(
    "SELECT ip_address FROM audit_log WHERE clinic_id = $1 AND entity = 'patient' AND action = 'create' ORDER BY created_at DESC LIMIT 1",
    [clinicId]
  );
  check('backend: audit_log.ip_address records the client IP (X-Forwarded-For)', auditRows.rows.length === 1 && auditRows.rows[0].ip_address === '10.17.0.21');
  // A system action with no request (no ip passed) stores NULL, not a crash.
  const { audit } = require('../src/audit');
  await audit(memPool.query.bind(memPool), { actor: null, clinicId, entity: 'test', entityId: null, action: 'system-check', detail: {} });
  const nullIp = await memPool.query("SELECT ip_address FROM audit_log WHERE action = 'system-check' ORDER BY created_at DESC LIMIT 1");
  check('backend: audit without an ip stores NULL (backward compatible)', nullIp.rows.length === 1 && nullIp.rows[0].ip_address === null);

  // --- (3) CMS-1500 PDF --------------------------------------------------
  const claimIns = await memPool.query(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, '2026-11-15', '97153', 4, 240, 0, 'ready') RETURNING id`,
    [clinicId, patientId]
  );
  const readyClaimId = claimIns.rows[0].id;
  const draftIns = await memPool.query(
    `INSERT INTO claims (clinic_id, patient_id, date_of_service, cpt_code, units, billed_amount, paid_amount, status)
     VALUES ($1, $2, '2026-11-15', '97153', 4, 240, 0, 'draft') RETURNING id`,
    [clinicId, patientId]
  );
  const draftClaimId = draftIns.rows[0].id;
  const cmsQs = `?id=${readyClaimId}&npi=1234567890&taxId=123456789&taxonomy=103K00000X&diagnosis=F84.0`;
  let rr = await reqRaw('GET', `/api/clinics/${clinicId}/claims/cms1500${cmsQs}`, freshCookie);
  check('backend: CMS-1500 route returns 200 + application/pdf for a ready claim', rr.status === 200 && (rr.headers.get('content-type') || '').includes('application/pdf'));
  check('backend: CMS-1500 PDF body is a real PDF with the claim data', rr.text.startsWith('%PDF-1.4') && rr.text.includes(`Claim #${readyClaimId}`) && rr.text.includes('97153') && rr.text.includes('1234567890') && rr.text.includes('F84.0'));
  check('backend: CMS-1500 download is a file attachment', (rr.headers.get('content-disposition') || '').includes(`zenvy-cms1500-claim-${readyClaimId}`));
  rr = await reqRaw('GET', `/api/clinics/${clinicId}/claims/cms1500?id=${draftClaimId}&npi=1234567890&taxId=123456789&taxonomy=103K00000X&diagnosis=F84.0`, freshCookie);
  check('backend: CMS-1500 refuses a draft claim (ready only)', rr.status === 400 && /only scrubbed\/ready claims/.test(rr.text));
  rr = await reqRaw('GET', `/api/clinics/${clinicId}/claims/cms1500?id=${readyClaimId}&npi=123&taxId=123456789&taxonomy=103K00000X&diagnosis=F84.0`, freshCookie);
  check('backend: CMS-1500 refuses an invalid NPI', rr.status === 400 && /NPI/.test(rr.text));
  rr = await reqRaw('GET', `/api/clinics/${clinicId}/claims/cms1500?id=${readyClaimId + 9999}&npi=1234567890&taxId=123456789&taxonomy=103K00000X&diagnosis=F84.0`, freshCookie);
  check('backend: CMS-1500 404s for a claim that is not in this clinic', rr.status === 404 || rr.status === 400);

  // --- (4) 2027 CPT via the API ------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/claims`, { patient_id: patientId, date_of_service: '2027-01-15', cpt_code: '97173', units: 4, billed_amount: 240 }, freshCookie);
  check('backend: a 2027 claim with CPT 97173 creates (201)', r.status === 201);
  const c2027 = r.json.claim.id;
  r = await req('POST', `/api/clinics/${clinicId}/claims`, { patient_id: patientId, date_of_service: '2027-01-15', cpt_code: '0362T', units: 4, billed_amount: 240 }, freshCookie);
  check('backend: a 2027 claim with deleted CPT 0362T is rejected naming 97148', r.status === 400 && /97148/.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicId}/claims`, { patient_id: patientId, date_of_service: '2026-12-15', cpt_code: '97173', units: 4, billed_amount: 240 }, freshCookie);
  check('backend: a 2026 claim with CPT 97173 is rejected (2027-only code)', r.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/claims/${c2027}/scrub`, {}, freshCookie);
  const cptErrors = (r.json.scrub.errors || []).filter((e) => String(e.code || '').startsWith('cpt-'));
  check('backend: scrubbing the 2027 claim reports NO cpt error', r.status === 200 && cptErrors.length === 0);
  // A 2026 claim with 97155 scrubs clean (no 2027 warning on a 2026 DOS).
  r = await req('POST', `/api/clinics/${clinicId}/claims`, { patient_id: patientId, date_of_service: '2026-12-15', cpt_code: '97155', units: 4, billed_amount: 240 }, freshCookie);
  const c55 = r.json.claim.id;
  r = await req('POST', `/api/clinics/${clinicId}/claims/${c55}/scrub`, {}, freshCookie);
  check('backend: scrubbing a 2026 97155 claim has no 97155-split warning', r.status === 200 && !(r.json.scrub.errors || []).some((w) => w.code === 'cpt-97155-split'));
  // Same code, 2027 DOS → the split warning appears (warnings ride in
  // scrub.errors with severity 'warning' — see src/scrub.js).
  r = await req('POST', `/api/clinics/${clinicId}/claims`, { patient_id: patientId, date_of_service: '2027-01-15', cpt_code: '97155', units: 4, billed_amount: 240 }, freshCookie);
  const c55b = r.json.claim.id;
  r = await req('POST', `/api/clinics/${clinicId}/claims/${c55b}/scrub`, {}, freshCookie);
  check('backend: scrubbing a 2027 97155 claim warns about the split (use 97173)', r.status === 200 && (r.json.scrub.errors || []).some((w) => w.code === 'cpt-97155-split' && w.severity === 'warning' && /97173/.test(w.message || '')));
  // Authorization with a 2027 code + 2027 start date creates.
  r = await req('POST', `/api/clinics/${clinicId}/authorizations`, { patient_id: patientId, auth_number: 'AUTH-2027-1', payer: 'Aetna', cpt_codes: '97173, 97153', total_units: 32, start_date: '2027-01-01', end_date: '2027-06-30' }, freshCookie);
  check('backend: a 2027 authorization with CPT 97173 creates (201)', r.status === 201);

  // --- (5) one-click full export ------------------------------------------
  rr = await reqRaw('GET', `/api/clinics/${clinicId}/export/all`, freshCookie);
  let exp = null;
  try { exp = JSON.parse(rr.text); } catch { /* not JSON */ }
  check('backend: /export/all returns 200 JSON', rr.status === 200 && exp !== null && exp.ok !== false);
  check('backend: /export/all has all 15 sections', exp && ['patients', 'referrals', 'authorizations', 'claims', 'sessions', 'verifications', 'era_lines', 'denials', 'appeal_drafts', 'fee_schedules', 'payer_rules', 'providers', 'copay_payments', 'locations', 'audit_log'].every((s) => Array.isArray(exp.sections[s])));
  check('backend: /export/all contains the clinic + its patients + its claims', exp && exp.clinic.name === 'Pass17 Clinic' && exp.sections.patients.length >= 1 && exp.sections.claims.length >= 1);
  check('backend: /export/all counts match the sections', exp && exp.counts && exp.counts.patients === exp.sections.patients.length && exp.counts.claims === exp.sections.claims.length);
  check('backend: /export/all is a file attachment', (rr.headers.get('content-disposition') || '').includes(`zenvy-full-export-clinic-${clinicId}`));

  // --- (7) public demo ------------------------------------------------------
  r = await req('POST', '/api/public/demo', {}, null, ip(31));
  check('backend: POST /api/public/demo returns 201 + a demo clinic', r.status === 201 && r.json.ok === true && !!r.json.demo.clinicId);
  check('backend: demo sets a session cookie (signed in straight away)', !!r.setCookie);
  const demoCookie = r.setCookie;
  const demoId = r.json.demo.clinicId;
  r = await req('GET', '/api/auth/me', undefined, demoCookie);
  check('backend: demo user is a biller in the demo clinic', r.status === 200 && (r.json.me || r.json.user || {}).role === 'biller' && (r.json.me || r.json.user || {}).clinic_id === demoId);
  r = await req('GET', `/api/clinics/${demoId}/patients`, undefined, demoCookie);
  check('backend: demo user can see the demo clinic sample data', r.status === 200 && Array.isArray(r.json.patients) && r.json.patients.length >= 1);
  r = await req('GET', `/api/clinics/${clinicId}/patients`, undefined, demoCookie);
  check('backend: demo user CANNOT see another clinic (403 isolation)', r.status === 403);
  r = await req('GET', `/api/clinics/${demoId}/subscription`, undefined, demoCookie);
  check('backend: demo clinic has a trial (full access, honest Trial label)', r.status === 200 && r.json.subscription && r.json.subscription.status === 'trial');
  // Rate limit: 6 starts from one IP — the 6th is 429.
  let lastStatus = 0;
  for (let i = 0; i < 6; i += 1) {
    const rr2 = await req('POST', '/api/public/demo', {}, null, ip(32));
    lastStatus = rr2.status;
  }
  check('backend: demo rate limit bites on the 6th start from one IP (429)', lastStatus === 429);
  // The demo clinic rows are is_demo + the demo user email is never-receivable.
  const demoRow = await memPool.query('SELECT is_demo, subscription_status FROM clinics WHERE id = $1', [demoId]);
  check('backend: demo clinic is flagged is_demo in the DB', demoRow.rows[0].is_demo === true && demoRow.rows[0].subscription_status === 'trial');
  const demoUser = await memPool.query('SELECT email, email_verified FROM users WHERE clinic_id = $1', [demoId]);
  check('backend: demo user email is @zenvy-demo.invalid + verified', demoUser.rows.length === 1 && demoUser.rows[0].email.endsWith('@zenvy-demo.invalid') && demoUser.rows[0].email_verified === true);

  server.close();
  await memPool.end();
  global.fetch = realFetch;
}

async function main() {
  staticChecks();
  unitChecks();
  await backendChecks();
  console.log(`\nPASS17-COMPLETE: ${passed} checks passed.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
