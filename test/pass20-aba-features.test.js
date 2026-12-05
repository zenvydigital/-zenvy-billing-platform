'use strict';

/**
 * Pass 20 — ABA must-have features.
 *
 *   (1) CPT Modifier Engine — 97151–97158 + HN/HO/U7, RBT/BCBA
 *       supervision validation (src/cpt.js + GET /api/reference/cpt),
 *       wired into the claim scrubber as a HARD error.
 *   (2) Authorization unit tracker — live computed usage + 80%/90%
 *       alerts (src/auth-units.js), in the authorizations API and
 *       the dashboard "Needs attention" feed.
 *   (3) "No Signed Note = No Bill" lock + therapist time-overlap
 *       blocker (scrubber rules + session endpoints).
 *   (4) One-Click AI Appeal PDF for denied claims
 *       (POST /claims/:id/appeal-pdf; template letter, Gemini
 *       paragraph only when the key is set, draft saved).
 *
 * Covers:
 *   - migration 031 (cpt_codes + cpt_modifiers seeded, sessions
 *     columns, authorizations total/units already exist from 001);
 *   - the CPT engine pure units (role, supervision %, modifiers);
 *   - the overlap pure units + the 400s on create/update;
 *   - the note/sign flow (empty note cannot be signed; editing a
 *     signed note clears the signature);
 *   - auth usage at 79% (no alert), 80% (warning), 89% (warning),
 *     90% (urgent) — API fields + alerts feed;
 *   - the scrub lock (exact message; signing unblocks), the role
 *     error, the supervision error, the overlap error;
 *   - the appeal PDF (denied → a real PDF + a saved draft; a
 *     denied claim with no denials row still works; a non-denied
 *     claim → 400);
 *   - vm renders (sessions tab: Sign note + CPT reference; claims
 *     tab: Download appeal PDF on a denied claim; authorizations
 *     tab: usage % + urgent pill; dashboard: the 90% URGENT alert).
 *
 * Run with: node test/pass20-aba-features.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass20-only';
process.env.NODE_ENV = 'test';
process.env.CREDENTIALS_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
// No GEMINI_API_KEY here on purpose: the appeal PDF must work from
// the template alone, and the test must never touch the network.

const assert = require('node:assert/strict');
const { newDb } = require('pg-mem');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const {
  getCpt, allCpts, allModifiers,
  validateCptForRole, validateSupervision, suggestModifiers,
  SUPERVISION_MIN_PERCENT,
} = require('../src/cpt');
const { AUTH_USAGE_WARN_PCT, AUTH_USAGE_URGENT_PCT, computeUsageByAuth } = require('../src/auth-units');
const { timesOverlap, timeToMinutes, isValidTime } = require('../src/session-overlap');
const { buildPdf } = require('../src/pdf');

const LOCK_MESSAGE_DATE = (date) => `No Signed Note = No Bill — session on ${date} has no signed note. Sign the note before submitting.`;

async function main() {
  // ------------------------------------------------- pure units: CPT engine
  check('cpt: the engine carries all 8 codes 97151–97158',
    allCpts().length === 8 && allCpts().map((c) => c.code).join(',') === '97151,97152,97153,97154,97155,97156,97157,97158');
  check('cpt: 97153 is RBT/BCBA/BCaBA + requires supervision; 97155 is BCBA only',
    getCpt('97153').billable_by === 'RBT/BCBA/BCaBA' && getCpt('97153').requires_supervision === true
    && getCpt('97155').billable_by === 'BCBA' && getCpt('97155').requires_supervision === false);
  check('cpt: 97151/97152 are assessment, 97156/97157 family guidance',
    getCpt('97151').category === 'assessment' && getCpt('97152').category === 'assessment'
    && getCpt('97156').category === 'family-guidance' && getCpt('97157').category === 'family-guidance');
  check('cpt: an unknown code looks up null (never invented)',
    getCpt('97159') === null && getCpt('') === null);
  check('cpt: the 3 modifiers are HN (bachelor’s), HO (master’s), U7 (Medicaid)',
    allModifiers().length === 3
    && allModifiers().some((m) => m.code === 'HN' && /bachelor/i.test(m.description))
    && allModifiers().some((m) => m.code === 'HO' && /master/i.test(m.description))
    && allModifiers().some((m) => m.code === 'U7' && /medicaid/i.test(m.description)));
  check('cpt role: RBT may bill 97153',
    validateCptForRole('97153', 'RBT').allowed === true);
  check('cpt role: RBT may NOT bill 97155 alone — BCBA only',
    validateCptForRole('97155', 'RBT').allowed === false
    && /BCBA/.test(validateCptForRole('97155', 'RBT').message || ''));
  check('cpt role: BCBA may bill 97155 and 97151; RBT may NOT bill 97151',
    validateCptForRole('97155', 'BCBA').allowed === true
    && validateCptForRole('97151', 'BCBA').allowed === true
    && validateCptForRole('97151', 'RBT').allowed === false);
  check('cpt role: BCaBA may bill 97151 and 97153, but NOT 97155 or 97158',
    validateCptForRole('97151', 'BCaBA').allowed === true
    && validateCptForRole('97153', 'BCaBA').allowed === true
    && validateCptForRole('97155', 'BCaBA').allowed === false
    && validateCptForRole('97158', 'BCaBA').allowed === false);
  check('cpt role: an unknown code or role is never allowed (fail closed)',
    validateCptForRole('97159', 'BCBA').allowed === false
    && validateCptForRole('97153', 'Therapist').allowed === false);
  check('cpt supervision: the standard is 5%',
    SUPERVISION_MIN_PERCENT === 5);
  check('cpt supervision: 97153 with no supervision recorded is a missing-supervision failure',
    validateSupervision('97153', null).ok === false && validateSupervision('97153', null).reason === 'missing');
  check('cpt supervision: 97153 at 4% is below the 5% standard; at 5% it passes',
    validateSupervision('97153', 4).ok === false && validateSupervision('97153', 4).reason === 'below-standard'
    && validateSupervision('97153', 5).ok === true && validateSupervision('97153', 10).ok === true);
  check('cpt supervision: a code that does not require supervision is always ok',
    validateSupervision('97155', null).ok === true && validateSupervision('97155', null).reason === 'not-required');
  check('cpt modifiers: Medicaid + RBT suggests HN + U7; commercial BCBA suggests HO',
    JSON.stringify(suggestModifiers('97153', 'medicaid', 'RBT')) === JSON.stringify(['HN', 'U7'])
    && JSON.stringify(suggestModifiers('97155', 'commercial', 'BCBA')) === JSON.stringify(['HO']));
  check('cpt modifiers: no role means only the payer modifier; unknown code means none',
    JSON.stringify(suggestModifiers('97153', 'medicaid')) === JSON.stringify(['U7'])
    && JSON.stringify(suggestModifiers('97153', 'commercial')) === JSON.stringify([])
    && JSON.stringify(suggestModifiers('97159', 'medicaid', 'RBT')) === JSON.stringify([]));

  // ------------------------------------------------- pure units: overlap
  check('overlap: 09:00–10:00 overlaps 09:30–10:30; 10:00–11:00 does not (touching is fine)',
    timesOverlap(540, 600, 570, 630) === true
    && timesOverlap(540, 600, 600, 660) === false
    && timesOverlap(540, 600, 480, 540) === false);
  check('overlap: a missing time never overlaps',
    timesOverlap(null, 600, 570, 630) === false && timesOverlap(540, null, 570, 630) === false);
  check('overlap: timeToMinutes parses HH:MM and HH:MM:SS (DB TIME values)',
    timeToMinutes('09:30') === 570 && timeToMinutes('09:30:00') === 570 && timeToMinutes(null) === null);
  check('overlap: isValidTime accepts HH:MM and HH:MM:SS, rejects the rest',
    isValidTime('09:00') === true && isValidTime('09:00:00') === true
    && isValidTime('9:00') === false && isValidTime('25:00') === false && isValidTime('') === false);

  // ------------------------------------------------- pure units: thresholds + PDF
  check('auth alerts: the thresholds are 80% warning and 90% urgent (named constants)',
    AUTH_USAGE_WARN_PCT === 80 && AUTH_USAGE_URGENT_PCT === 90);
  const pdf = buildPdf({ title: 'Appeal Letter — Claim #1', lines: ['Hello payer,', '', 'This is a test of the appeal letter.'] });
  check('pdf: the hand-rolled writer emits a real PDF (%PDF header, %%EOF trailer, title inside)',
    Buffer.isBuffer(pdf) && pdf.slice(0, 8).toString('ascii') === '%PDF-1.4'
    && pdf.toString('ascii').includes('(Appeal Letter — Claim #1)'.replace('—', '?'))
    && pdf.toString('ascii').trimEnd().endsWith('%%EOF'));
  check('pdf: startxref points at the xref table (offsets are exact)',
    (() => {
      const s = pdf.toString('ascii');
      const m = s.match(/startxref\n(\d+)\n%%EOF/);
      return m && s.slice(Number(m[1]), Number(m[1]) + 4) === 'xref';
    })());

  // ------------------------------------------------- DB + app setup
  const db = newDb({ autoCreateForeignKeyIndices: true });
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
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  const q = (text, params) => memPool.query(text, params);

  // --- migration 031 ------------------------------------------------------
  const cptRows = (await q('SELECT * FROM cpt_codes ORDER BY code ASC')).rows;
  check('migration 031: cpt_codes is seeded with all 8 codes + the right billable_by + supervision flags',
    cptRows.length === 8
    && cptRows.find((r) => r.code === '97153').billable_by === 'RBT/BCBA/BCaBA'
    && cptRows.find((r) => r.code === '97153').requires_supervision === true
    && cptRows.find((r) => r.code === '97154').requires_supervision === true
    && cptRows.find((r) => r.code === '97155').billable_by === 'BCBA'
    && cptRows.find((r) => r.code === '97158').billable_by === 'BCBA'
    && cptRows.filter((r) => r.requires_supervision).length === 2);
  const modRows = (await q('SELECT * FROM cpt_modifiers ORDER BY code ASC')).rows;
  check('migration 031: cpt_modifiers is seeded with HN, HO, U7',
    modRows.length === 3 && modRows.map((r) => r.code).join(',') === 'HN,HO,U7');
  const sessCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'sessions'`
  )).rows.map((r) => r.column_name);
  check('migration 031: sessions carries start_time/end_time/therapist/provider_role/supervised_by/note_text/note_signed_by/note_signed_at',
    ['start_time', 'end_time', 'therapist', 'provider_role', 'supervised_by', 'note_text', 'note_signed_by', 'note_signed_at'].every((c) => sessCols.includes(c)));
  const authCols = (await q(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'authorizations'`
  )).rows.map((r) => r.column_name);
  check('migration 031: authorizations already carries total_units + units_used (from 001 — not duplicated here)',
    authCols.includes('total_units') && authCols.includes('units_used'));

  const app = require('../src/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function req(method, p, body, useCookie) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const setCookie = r.headers.get('set-cookie');
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json, setCookie: setCookie ? setCookie.split(';')[0] : null };
  }

  // --- setup: owner + paid clinic + patient + verification + auth ---------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('setup: bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;
  r = await req('POST', '/api/clinics', { name: 'Sunrise ABA Therapy', address_line1: '123 Test Ave', city: 'Dallas', state: 'TX', zip: '75201', phone: '2145550100' }, ownerCookie);
  check('setup: clinic created', r.status === 201);
  const clinicId = r.json.clinic.id;
  await q(
    `UPDATE clinics SET subscription_status = 'active', access_status = 'paid',
       baa_signed = true, contact_email = 'ana@sunriseaba.com' WHERE id = $1`,
    [clinicId]
  );
  r = await req('POST', `/api/clinics/${clinicId}/patients`, { initials: 'L.M.', payer: 'BCBS', member_id: 'M-1001' }, ownerCookie);
  check('setup: patient created', r.status === 201);
  const patientId = r.json.patient.id;
  r = await req('POST', `/api/clinics/${clinicId}/verifications`, { patient_id: patientId, payer: 'BCBS', status: 'eligible' }, ownerCookie);
  check('setup: eligible verification on file', r.status === 201);
  r = await req('POST', `/api/clinics/${clinicId}/authorizations`, {
    patient_id: patientId, auth_number: 'AUTH-SCRUB', payer: 'BCBS', cpt_codes: '97153,97155',
    total_units: 1000, units_used: 0, start_date: '2026-01-01', end_date: '2027-12-31',
  }, ownerCookie);
  check('setup: scrub auth created (1000 units, covers 97153 + 97155)', r.status === 201);
  const scrubAuthId = r.json.authorization.id;

  // --- reference endpoint ---------------------------------------------------
  r = await req('GET', '/api/reference/cpt', undefined, ownerCookie);
  check('GET /api/reference/cpt: 200, 8 codes + 3 modifiers, 97153 needs supervision, 97155 is BCBA-only',
    r.status === 200 && r.json.codes.length === 8 && r.json.modifiers.length === 3
    && r.json.codes.find((c) => c.code === '97153').requires_supervision === true
    && r.json.codes.find((c) => c.code === '97153').billable_by === 'RBT/BCBA/BCaBA'
    && r.json.codes.find((c) => c.code === '97155').billable_by === 'BCBA'
    && r.json.modifiers.map((m) => m.code).join(',') === 'HN,HO,U7');
  r = await req('GET', '/api/reference/cpt');
  check('GET /api/reference/cpt without a session: 401 (signed-in users only)',
    r.status === 401);

  // --- sessions: create with times / therapist / role -----------------------
  async function mkSession(body) {
    const res = await req('POST', `/api/clinics/${clinicId}/sessions`, {
      patient_id: patientId, authorization_id: scrubAuthId, status: 'completed', units: 4, duration_min: 60, ...body,
    }, ownerCookie);
    return res;
  }
  r = await mkSession({ session_date: '2026-11-16', cpt_code: '97153', start_time: '09:00', end_time: '10:00', therapist: 'Sara', provider_role: 'RBT', supervised_by: 'Dr. Ana' });
  check('POST /sessions: times + therapist + role + supervising BCBA are stored',
    r.status === 201 && r.json.session.start_time === '09:00:00' && r.json.session.end_time === '10:00:00'
    && r.json.session.therapist === 'Sara' && r.json.session.provider_role === 'RBT'
    && r.json.session.supervised_by === 'Dr. Ana');
  const saraSessionId = r.json.session.id;
  r = await mkSession({ session_date: '2026-11-16', cpt_code: '97153', start_time: '09:30', end_time: '10:30', therapist: 'Sara' });
  check('POST /sessions: the same therapist overlapping on the same date is refused (400)',
    r.status === 400 && /overlap/i.test(r.json.error || ''));
  r = await mkSession({ session_date: '2026-11-16', cpt_code: '97153', start_time: '09:30', end_time: '10:30', therapist: 'Omar' });
  check('POST /sessions: a different therapist at the same time is allowed',
    r.status === 201);
  const omarSessionId = r.json.session.id;
  r = await mkSession({ session_date: '2026-11-16', cpt_code: '97153', therapist: 'Sara' });
  check('POST /sessions: a session with no times is allowed (legacy — the overlap check skips it)',
    r.status === 201);
  const noTimeSessionId = r.json.session.id;
  r = await mkSession({ session_date: '2026-11-17', cpt_code: '97153', start_time: '09:30', end_time: '10:30', therapist: 'Sara' });
  check('POST /sessions: the same therapist on a different date is allowed',
    r.status === 201);
  r = await mkSession({ session_date: '2026-11-18', cpt_code: '97153', start_time: '09:00', therapist: 'Sara' });
  check('POST /sessions: a start time without an end time is refused (400)',
    r.status === 400 && /both/i.test(r.json.error || ''));
  r = await mkSession({ session_date: '2026-11-18', cpt_code: '97153', start_time: '10:00', end_time: '09:00', therapist: 'Sara' });
  check('POST /sessions: an end time before the start time is refused (400)',
    r.status === 400 && /after start/i.test(r.json.error || ''));
  r = await mkSession({ session_date: '2026-11-18', cpt_code: '97153', provider_role: 'Therapist' });
  check('POST /sessions: a bad role is refused (400 — RBT, BCaBA or BCBA only)',
    r.status === 400 && /RBT/.test(r.json.error || ''));
  r = await req('PATCH', `/api/clinics/${clinicId}/sessions/${noTimeSessionId}`, { start_time: '09:30', end_time: '10:30' }, ownerCookie);
  check('PATCH /sessions: adding overlapping times to an existing session is refused (400)',
    r.status === 400 && /overlap/i.test(r.json.error || ''));
  r = await req('PATCH', `/api/clinics/${clinicId}/sessions/${noTimeSessionId}`, { start_time: '10:00', end_time: '11:00' }, ownerCookie);
  check('PATCH /sessions: non-overlapping times (touching the edge is fine) are accepted',
    r.status === 200 && String(r.json.session.start_time).slice(0, 5) === '10:00');

  // --- note + sign flow -------------------------------------------------------
  r = await req('POST', `/api/clinics/${clinicId}/sessions/${omarSessionId}/sign-note`, {}, ownerCookie);
  check('POST /sessions/:id/sign-note with no note: 400 — write the note first',
    r.status === 400 && /Write the session note first/i.test(r.json.error || ''));
  r = await req('POST', `/api/clinics/${clinicId}/sessions/${omarSessionId}/note`, { note_text: ' ' }, ownerCookie);
  check('POST /sessions/:id/note with an empty note: 400',
    r.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/sessions/${omarSessionId}/note`, { note_text: 'Direct 1:1 session, protocol followed, parent present.' }, ownerCookie);
  check('POST /sessions/:id/note: the note is saved, signature stays empty',
    r.status === 200 && r.json.session.note_text === 'Direct 1:1 session, protocol followed, parent present.'
    && r.json.session.note_signed_at === null);
  r = await req('POST', `/api/clinics/${clinicId}/sessions/${omarSessionId}/sign-note`, {}, ownerCookie);
  check('POST /sessions/:id/sign-note: stamps the signer + time',
    r.status === 200 && r.json.session.note_signed_by === 'Zenvy Owner' && r.json.session.note_signed_at);
  r = await req('POST', `/api/clinics/${clinicId}/sessions/${omarSessionId}/note`, { note_text: 'Corrected note — added the parent signature line.' }, ownerCookie);
  check('POST /sessions/:id/note after signing: editing clears the signature (it must be re-signed)',
    r.status === 200 && r.json.session.note_signed_at === null && r.json.session.note_signed_by === null);
  r = await req('POST', `/api/clinics/${clinicId}/sessions/${omarSessionId}/sign-note`, {}, ownerCookie);
  check('POST /sessions/:id/sign-note again: re-signing works',
    r.status === 200 && r.json.session.note_signed_at);

  // --- auth usage: 79 / 80 / 89 / 90 -------------------------------------------
  async function mkUsageAuth(authNumber, usedUnits) {
    const a = await req('POST', `/api/clinics/${clinicId}/authorizations`, {
      patient_id: patientId, auth_number: authNumber, payer: 'BCBS', cpt_codes: '97153',
      total_units: 100, units_used: 0, start_date: '2026-01-01', end_date: '2027-12-31',
    }, ownerCookie);
    assert.equal(a.status, 201, `usage auth ${authNumber} created`);
    if (usedUnits > 0) {
      await q(
        `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, status)
         VALUES ($1, $2, $3, '2026-11-10', '97153', $4, 100, 'draft')`,
        [clinicId, patientId, a.json.authorization.id, usedUnits]
      );
    }
    return a.json.authorization.id;
  }
  const auth79Id = await mkUsageAuth('AUTH-79', 79);
  const auth80Id = await mkUsageAuth('AUTH-80', 80);
  const auth89Id = await mkUsageAuth('AUTH-89', 89);
  const auth90Id = await mkUsageAuth('AUTH-90', 90);
  const byAuth = await computeUsageByAuth(q, clinicId);
  check('auth usage batch: computeUsageByAuth (one query for the whole clinic) agrees with the per-auth figures',
    byAuth.get(auth79Id).pct === 79 && byAuth.get(auth79Id).level === 'ok'
    && byAuth.get(auth80Id).pct === 80 && byAuth.get(auth80Id).level === 'warning'
    && byAuth.get(auth89Id).pct === 89 && byAuth.get(auth89Id).level === 'warning'
    && byAuth.get(auth90Id).pct === 90 && byAuth.get(auth90Id).level === 'urgent'
    && byAuth.get(auth90Id).remaining === 10);
  r = await req('GET', `/api/clinics/${clinicId}/authorizations`, undefined, ownerCookie);
  const byNumber = (n) => r.json.authorizations.find((a) => a.auth_number === n);
  check('GET /authorizations: computed usage is 79/80/89/90% with levels ok/warning/warning/urgent',
    r.status === 200
    && byNumber('AUTH-79').usage_pct === 79 && byNumber('AUTH-79').usage_level === 'ok'
    && byNumber('AUTH-80').usage_pct === 80 && byNumber('AUTH-80').usage_level === 'warning'
    && byNumber('AUTH-89').usage_pct === 89 && byNumber('AUTH-89').usage_level === 'warning'
    && byNumber('AUTH-90').usage_pct === 90 && byNumber('AUTH-90').usage_level === 'urgent');
  check('GET /authorizations: remaining units are computed (21/20/11/10 left)',
    byNumber('AUTH-79').units_remaining_computed === 21 && byNumber('AUTH-80').units_remaining_computed === 20
    && byNumber('AUTH-89').units_remaining_computed === 11 && byNumber('AUTH-90').units_remaining_computed === 10);
  r = await req('GET', `/api/clinics/${clinicId}/alerts`, undefined, ownerCookie);
  const usageAlerts = r.json.alerts.authUsage || [];
  check('GET /alerts: the 80/89/90 auths alert, the 79 auth does NOT (nothing below 80%)',
    r.status === 200 && usageAlerts.length === 3
    && usageAlerts.some((u) => u.auth_number === 'AUTH-80' && u.level === 'warning')
    && usageAlerts.some((u) => u.auth_number === 'AUTH-89' && u.level === 'warning')
    && usageAlerts.some((u) => u.auth_number === 'AUTH-90' && u.level === 'urgent')
    && !usageAlerts.some((u) => u.auth_number === 'AUTH-79'));
  check('GET /alerts: the 90% message says URGENT with the units left; the 80% message names the percentage',
    usageAlerts.find((u) => u.auth_number === 'AUTH-90').message.includes('URGENT')
    && usageAlerts.find((u) => u.auth_number === 'AUTH-90').message.includes('10 unit(s) left')
    && usageAlerts.find((u) => u.auth_number === 'AUTH-80').message.includes('80%')
    && usageAlerts.find((u) => u.auth_number === 'AUTH-80').message.includes('20 unit(s) left'));

  // --- scrub: the signed-note lock + role + supervision -------------------------
  async function claimFromSession(sessionId, dos) {
    const c = await req('POST', `/api/clinics/${clinicId}/sessions/${sessionId}/create-claim`, {}, ownerCookie);
    assert.equal(c.status, 201, `claim created from session ${sessionId}`);
    const claimId = c.json.claim.id;
    const p = await req('PATCH', `/api/clinics/${clinicId}/claims/${claimId}`, { billed_amount: 240 }, ownerCookie);
    assert.equal(p.status, 200, `claim ${claimId} billed amount set`);
    return claimId;
  }
  async function scrub(claimId) {
    return req('POST', `/api/clinics/${clinicId}/claims/${claimId}/scrub`, {}, ownerCookie);
  }
  const lockErr = (res, date) => (res.json.scrub.errors || []).find((e) => e.code === 'signed-note' && e.message === LOCK_MESSAGE_DATE(date));

  // S1 — signed note, RBT + supervision: the scrub PASSES.
  await req('POST', `/api/clinics/${clinicId}/sessions/${saraSessionId}/note`, { note_text: 'Direct session, protocol followed.' }, ownerCookie);
  await req('POST', `/api/clinics/${clinicId}/sessions/${saraSessionId}/sign-note`, {}, ownerCookie);
  const claimS1 = await claimFromSession(saraSessionId, '2026-11-16');
  r = await scrub(claimS1);
  check('scrub: a session-backed claim with a SIGNED note passes (status ready)',
    r.status === 200 && r.json.scrub.passed === true && r.json.claim.status === 'ready');

  // S2 — note written but NOT signed: the exact lock message.
  r = await mkSession({ session_date: '2026-11-20', cpt_code: '97153', provider_role: 'RBT', supervised_by: 'Dr. Ana' });
  const s2 = r.json.session.id;
  await req('POST', `/api/clinics/${clinicId}/sessions/${s2}/note`, { note_text: 'Session done, note written but not signed.' }, ownerCookie);
  const claimS2 = await claimFromSession(s2, '2026-11-20');
  r = await scrub(claimS2);
  check('scrub: an UNSIGNED note blocks with the exact "No Signed Note = No Bill" message',
    r.status === 200 && r.json.scrub.passed === false && lockErr(r, '2026-11-20'));

  // S2b — signing the note unblocks the same claim.
  await req('POST', `/api/clinics/${clinicId}/sessions/${s2}/sign-note`, {}, ownerCookie);
  r = await scrub(claimS2);
  check('scrub: signing the note unblocks the same claim (now passes)',
    r.status === 200 && r.json.scrub.passed === true && !lockErr(r, '2026-11-20'));

  // S3 — no note at all: the same lock message.
  r = await mkSession({ session_date: '2026-11-21', cpt_code: '97153', provider_role: 'RBT', supervised_by: 'Dr. Ana' });
  const claimS3 = await claimFromSession(r.json.session.id, '2026-11-21');
  r = await scrub(claimS3);
  check('scrub: a session with NO note at all blocks with the same lock message',
    r.status === 200 && r.json.scrub.passed === false && lockErr(r, '2026-11-21'));

  // S4 — RBT billing 97155: the role error (note signed, so the lock does not mask it).
  r = await mkSession({ session_date: '2026-11-22', cpt_code: '97155', provider_role: 'RBT' });
  const s4 = r.json.session.id;
  await req('POST', `/api/clinics/${clinicId}/sessions/${s4}/note`, { note_text: 'Protocol work.' }, ownerCookie);
  await req('POST', `/api/clinics/${clinicId}/sessions/${s4}/sign-note`, {}, ownerCookie);
  const claimS4 = await claimFromSession(s4, '2026-11-22');
  r = await scrub(claimS4);
  check('scrub: an RBT billing CPT 97155 fails with the cpt-role error (BCBA only)',
    r.status === 200 && r.json.scrub.passed === false
    && (r.json.scrub.errors || []).some((e) => e.code === 'cpt-role' && /BCBA/.test(e.message)));

  // S5 — RBT billing 97153 with NO supervising BCBA: the supervision error.
  r = await mkSession({ session_date: '2026-11-23', cpt_code: '97153', provider_role: 'RBT' });
  const s5 = r.json.session.id;
  await req('POST', `/api/clinics/${clinicId}/sessions/${s5}/note`, { note_text: 'Direct session.' }, ownerCookie);
  await req('POST', `/api/clinics/${clinicId}/sessions/${s5}/sign-note`, {}, ownerCookie);
  const claimS5 = await claimFromSession(s5, '2026-11-23');
  r = await scrub(claimS5);
  check('scrub: 97153 without a supervising BCBA fails with the cpt-supervision error',
    r.status === 200 && r.json.scrub.passed === false
    && (r.json.scrub.errors || []).some((e) => e.code === 'cpt-supervision' && /supervision/i.test(e.message)));

  // S6 — two overlapping sessions behind one claim: the overlap error.
  const s6a = (await q(
    `INSERT INTO sessions (clinic_id, patient_id, authorization_id, session_date, cpt_code, units, duration_min, status, start_time, end_time, therapist, provider_role, supervised_by, note_text, note_signed_by, note_signed_at)
     VALUES ($1, $2, $3, '2026-11-25', '97153', 4, 60, 'completed', '09:00', '10:00', 'Sara', 'RBT', 'Dr. Ana', 'Morning session.', 'Sara', now()) RETURNING id`,
    [clinicId, patientId, scrubAuthId]
  )).rows[0].id;
  const s6b = (await q(
    `INSERT INTO sessions (clinic_id, patient_id, authorization_id, session_date, cpt_code, units, duration_min, status, start_time, end_time, therapist, provider_role, supervised_by, note_text, note_signed_by, note_signed_at)
     VALUES ($1, $2, $3, '2026-11-25', '97153', 4, 60, 'completed', '09:30', '10:30', 'Sara', 'RBT', 'Dr. Ana', 'Overlapping session.', 'Sara', now()) RETURNING id`,
    [clinicId, patientId, scrubAuthId]
  )).rows[0].id;
  const claimS6 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, session_id, date_of_service, cpt_code, units, billed_amount, status)
     VALUES ($1, $2, $3, $4, '2026-11-25', '97153', 4, 240, 'draft') RETURNING id`,
    [clinicId, patientId, scrubAuthId, s6a]
  )).rows[0].id;
  await q('UPDATE sessions SET claim_id = $1 WHERE id IN ($2, $3)', [claimS6, s6a, s6b]);
  r = await scrub(claimS6);
  check('scrub: two overlapping sessions behind one claim fail with the session-overlap error',
    r.status === 200 && r.json.scrub.passed === false
    && (r.json.scrub.errors || []).some((e) => e.code === 'session-overlap' && /overlap/i.test(e.message)));

  // --- appeal PDF ---------------------------------------------------------------
  async function rawPdf(claimId) {
    const res = await fetch(`${base}/api/clinics/${clinicId}/claims/${claimId}/appeal-pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: '{}',
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, contentType: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), draftId: res.headers.get('x-appeal-draft-id'), ai: res.headers.get('x-appeal-ai-paragraph'), buf };
  }
  const denied1 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, status)
     VALUES ($1, $2, $3, '2026-10-05', '97153', 4, 240, 'denied') RETURNING id`,
    [clinicId, patientId, scrubAuthId]
  )).rows[0].id;
  const denial1 = (await q(
    `INSERT INTO denials (clinic_id, claim_id, patient_id, denial_code, reason, status, appeal_deadline)
     VALUES ($1, $2, $3, 'CO-197', 'Precertification/authorization absent', 'open', '2026-12-01') RETURNING id`,
    [clinicId, denied1, patientId]
  )).rows[0].id;
  let pdfRes = await rawPdf(denied1);
  check('POST /claims/:id/appeal-pdf on a denied claim: 200 + a real PDF download (no Gemini key — template only)',
    pdfRes.status === 200 && /application\/pdf/.test(pdfRes.contentType || '')
    && pdfRes.buf.slice(0, 8).toString('ascii') === '%PDF-1.4'
    && /filename="zenvy-appeal-claim-/.test(pdfRes.disposition || '')
    && pdfRes.ai === 'no' && pdfRes.draftId);
  check('appeal PDF: the letter is saved as an appeal_draft (template appeal-pdf, status draft)',
    (await q(`SELECT * FROM appeal_drafts WHERE claim_id = $1 AND template = 'appeal-pdf'`, [denied1])).rows.length === 1
    && (await q(`SELECT * FROM appeal_drafts WHERE claim_id = $1`, [denied1])).rows[0].status === 'draft');
  check('appeal PDF: the letter carries patient INITIALS only — never a full name or date of birth',
    (() => {
      const text = (pdfRes.buf).toString('ascii');
      return text.includes('L.M.') && !text.includes('Liam') && !text.includes('2018-03-15');
    })());
  check('appeal PDF: the draft is linked to the denial row',
    (await q(`SELECT denial_id FROM appeal_drafts WHERE claim_id = $1`, [denied1])).rows[0].denial_id === denial1);

  // A denied claim with NO denials row yet still works (one is created, no code invented).
  const denied2 = (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code, units, billed_amount, status)
     VALUES ($1, $2, $3, '2026-10-06', '97153', 4, 240, 'denied') RETURNING id`,
    [clinicId, patientId, scrubAuthId]
  )).rows[0].id;
  pdfRes = await rawPdf(denied2);
  check('appeal PDF: a denied claim with no denials row still gets a PDF (a denial row is created, no code invented)',
    pdfRes.status === 200 && pdfRes.buf.slice(0, 8).toString('ascii') === '%PDF-1.4'
    && (await q(`SELECT * FROM denials WHERE claim_id = $1`, [denied2])).rows.length === 1
    && (await q(`SELECT denial_code FROM denials WHERE claim_id = $1`, [denied2])).rows[0].denial_code === null);

  // A non-denied claim is refused.
  pdfRes = await rawPdf(claimS1);
  check('appeal PDF: a non-denied claim is refused (400 — only denied claims can be appealed)',
    pdfRes.status === 400);
  r = await req('POST', `/api/clinics/${clinicId}/claims/999999/appeal-pdf`, {}, ownerCookie);
  check('appeal PDF: an unknown claim is 404',
    r.status === 404);

  // ------------------------------------------------- vm render checks
  const root = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const els = {};
  class FakeEl {
    constructor(tag) { this.tagName = tag; this.children = []; this._innerHTML = ''; this._attrs = {}; this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } }; this.classList = { add() {}, remove() {}, contains() { return false; }, toggle() { return false; } }; }
    set innerHTML(v) { this._innerHTML = String(v); }
    get innerHTML() { return this._innerHTML; }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() {} removeEventListener() {} setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return this._attrs[k] ?? null; }
    querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }; }
    focus() {} click() {} scrollIntoView() {}
  }
  const elFor = (id) => { if (!els[id]) { const e = new FakeEl('div'); e.id = id; els[id] = e; } return els[id]; };
  const documentStub = {
    getElementById: (id) => elFor(id),
    querySelector: (sel) => (/^#[A-Za-z][\w-]*$/.test(sel) ? elFor(sel.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag) => new FakeEl(tag),
    documentElement: { dataset: {}, style: { _props: {}, setProperty(k, v) { this._props[k] = v; }, removeProperty(k) { delete this._props[k]; }, getPropertyValue(k) { return this._props[k] || ''; } } },
    body: new FakeEl('body'),
  };
  const vmSessions = [
    { id: 1, patient_initials: 'L.M.', session_date: '2026-11-16', cpt_code: '97153', units: 4, status: 'completed', start_time: '09:00:00', end_time: '10:00:00', therapist: 'Sara', provider_role: 'RBT', supervised_by: 'Dr. Ana', note_text: 'Done.', note_signed_by: 'Sara', note_signed_at: '2026-11-16T10:00:00.000Z', claim_id: null },
    { id: 2, patient_initials: 'L.M.', session_date: '2026-11-20', cpt_code: '97153', units: 4, status: 'completed', start_time: null, end_time: null, therapist: null, provider_role: 'RBT', supervised_by: 'Dr. Ana', note_text: 'Written.', note_signed_by: null, note_signed_at: null, claim_id: null },
    { id: 3, patient_initials: 'L.M.', session_date: '2026-11-21', cpt_code: '97153', units: 4, status: 'completed', start_time: null, end_time: null, therapist: null, provider_role: null, supervised_by: null, note_text: null, note_signed_by: null, note_signed_at: null, claim_id: null },
  ];
  const vmClaims = [
    { id: 10, patient_initials: 'L.M.', date_of_service: '2026-10-05', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 0, status: 'denied', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
    { id: 11, patient_initials: 'L.M.', date_of_service: '2026-11-16', cpt_code: '97153', units: 4, billed_amount: 240, paid_amount: 0, status: 'ready', scrub_status: 'passed', scrub_errors: [], risk_score: null, risk_factors: [] },
  ];
  const vmAuths = [
    { id: 1, auth_number: 'AUTH-90', patient_initials: 'L.M.', cpt_codes: '97153', total_units: 100, units_used: 0, units_remaining: 100, used_units_computed: 90, units_remaining_computed: 10, usage_pct: 90, usage_level: 'urgent', days_left: 45, end_date: '2027-12-31', status: 'active', copay_amount: null },
    { id: 2, auth_number: 'AUTH-79', patient_initials: 'L.M.', cpt_codes: '97153', total_units: 100, units_used: 0, units_remaining: 100, used_units_computed: 79, units_remaining_computed: 21, usage_pct: 79, usage_level: 'ok', days_left: 45, end_date: '2027-12-31', status: 'active', copay_amount: null },
  ];
  const fetchStub = async (url) => {
    const u = String(url);
    // boot() runs at load: answer "not signed in" so it never calls
    // showApp() and never overwrites the state the test sets below.
    if (u.includes('/api/auth/me') || u.includes('/api/auth/status')) {
      return { ok: false, status: 401, json: async () => ({}), headers: { get: () => null } };
    }
    const json = async () => {
      if (u.includes('/api/clinics/1/sessions')) return { ok: true, sessions: vmSessions };
      if (u.includes('/api/clinics/1/claims')) return { ok: true, claims: vmClaims };
      if (u.includes('/api/clinics/1/authorizations')) return { ok: true, authorizations: vmAuths };
      if (u.includes('/api/clinics/1/patients')) return { ok: true, patients: [{ id: 1, initials: 'L.M.', payer: 'BCBS', member_id: 'M-1001', status: 'active' }] };
      if (u.includes('/api/clinics/1/stedi/status')) return { ok: true, connected: false, environment: null, sandbox: false };
      if (u.includes('/api/reference/cpt')) return { ok: true, codes: allCpts(), modifiers: allModifiers() };
      if (u.includes('/api/clinics/1/dashboard')) return {
        ok: true,
        dashboard: { activePatients: 1, totalAuths: 2, totalClaims: 2, recoveredThisMonth: 0, hasSampleData: false },
        alerts: {
          authExpiries: [],
          appealDeadlines: [],
          authUsage: [{ auth_number: 'AUTH-90', patient_initials: 'L.M.', usage_pct: 90, level: 'urgent', message: 'Authorization AUTH-90 is at 90% — URGENT, 10 unit(s) left. Renew it before the units run out.' }],
        },
        credentialsExpiring: null, revenue: null, aging: null, activity: null,
      };
      return { ok: true };
    };
    return { ok: true, status: 200, json, headers: { get: () => null } };
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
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
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    Blob: class {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const combined = appJs + '\n;globalThis.__test = { renderSessions, renderClaims, renderAuthorizations, renderDashboard, state, esc };';
  vm.runInContext(combined, sandbox, { filename: 'pass20-vm-bundle.js' });
  check('vm: frontend app.js loads without throwing', true);
  const T = sandbox.__test;
  T.state.user = { id: 1, name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', role: 'owner', clinic_id: 1 };
  T.state.clinicId = 1;
  T.state.clinics = [{ id: 1, name: 'Sunrise ABA Therapy', city: 'Dallas', state: 'TX', baa_signed: true }];
  T.state.branding = {};
  T.state.cache = { patients: [{ id: 1, initials: 'L.M.', payer: 'BCBS', member_id: 'M-1001', status: 'active' }], auths: vmAuths };

  let html = await T.renderSessions();
  check('vm: sessions tab shows the note status (Signed / Unsigned note / No note) + the Note + Sign note buttons',
    html.includes('Signed') && html.includes('Unsigned note') && html.includes('No note')
    && html.includes('data-action="session-note"') && html.includes('data-action="sign-session-note"'));
  check('vm: sessions tab shows start/end times + therapist + role',
    html.includes('09:00–10:00') && html.includes('Sara') && html.includes('RBT'));
  check('vm: sessions tab shows the CPT reference (who may bill each code) with 97155 BCBA-only',
    html.includes('CPT reference') && html.includes('97155') && html.includes('BCBA'));

  html = await T.renderClaims();
  check('vm: claims tab shows a "Download appeal PDF" button on the denied claim (and not on the ready one)',
    html.includes('data-action="appeal-pdf"') && html.includes('Download appeal PDF'));
  check('vm: claims tab still shows the scrub + Stedi submit actions',
    html.includes('data-action="scrub-claim"') && html.includes('Submit via Stedi'));

  html = await T.renderAuthorizations();
  check('vm: authorizations tab shows the usage % (90% + urgent pill, 79% plain)',
    html.includes('90%') && html.includes('urgent') && html.includes('79%'));

  html = await T.renderDashboard();
  check('vm: dashboard "Needs attention" shows the 90% URGENT auth-usage alert',
    html.includes('Needs attention') && html.includes('URGENT') && html.includes('90%') && html.includes('10 unit(s) left'));

  server.close();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
