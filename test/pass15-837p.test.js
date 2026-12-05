'use strict';

/**
 * Pass 15, feature 1 verification test — EDI 837P download (server only).
 *
 * Runs the billing router over HTTP against an in-memory Postgres
 * (pg-mem). No live DB, no network, no real data.
 *
 * Covers:
 *   - src/edi837p.js builder: ISA/GS/ST/BHT/SE/GE/IEA envelope with
 *     CORRECT SE01/GE01/IEA01 counts; every required loop (1000A,
 *     1000B, 2010AA with the real NPI + REF*EI tax ID + PRV taxonomy,
 *     2010BA with real patient initials + member ID, 2010BB with the
 *     real payer, 2300 CLM with the real billed amount + DTP date of
 *     service + HI diagnosis + REF*G1 auth number, 2400 SV1 with the
 *     real CPT + units + amount);
 *   - modifiers/POS parsed from claim-notes markers ("Modifier: HN",
 *     "Modifiers: HN, 95", "POS: 12") and absent otherwise (CPT-only
 *     SV1, POS 11 Office);
 *   - invalid NPI / Tax ID / taxonomy / diagnosis rejected with a
 *     plain message naming the bad field;
 *   - route GET /claims/837p: ready claims download (200, text/plain,
 *     attachment filename, body contains the claim data); a draft
 *     claim in ids -> 400; another clinic's claim id -> 400; missing
 *     ids -> 400; missing/invalid provider fields -> 400;
 *     unauthenticated request -> 401; download audit-logged (file
 *     content itself is never logged).
 *
 * This is a FILE DOWNLOAD ONLY — nothing here submits a claim
 * anywhere. The downloaded file is for the clinic to upload to
 * Office Ally / Availity themselves.
 *
 * Run with: node test/pass15-837p.test.js
 */

process.env.JWT_SECRET = 'test-secret-for-pass15-837p-only';
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const express = require('express');
const { newDb } = require('pg-mem');

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  [ok] ${name}`);
}

const PROVIDER = { npi: '1234567890', taxId: '123456789', taxonomy: '103K00000X', diagnosis: 'F84.0' };
const CLINIC = { name: 'Sunrise ABA Therapy', address_line1: '123 Test Ave', city: 'Fort Lauderdale', state: 'FL', zip: '33301', phone: '9545550100' };

function segmentsOf(edi) {
  return edi.trim().split('\n').map((s) => s.replace(/~$/, ''));
}

async function main() {
  // --- builder unit tests (no DB) ---------------------------------------
  const { build837P, validateProvider, parseNotesMarkers, POS_MAP } = require('../src/edi837p');

  check('POS map: Home 12, Clinic/Office 11, School 03, Telehealth 02',
    POS_MAP.HOME === '12' && POS_MAP.OFFICE === '11' && POS_MAP.CLINIC === '11'
    && POS_MAP.SCHOOL === '03' && POS_MAP.TELEHEALTH === '02');

  const claimA = {
    id: 101, date_of_service: '2026-11-20', cpt_code: '97153', units: 4,
    billed_amount: 240.00, notes: 'Modifier: HN, POS: 12',
    patient_initials: 'L.M.', member_id: 'M12345', payer: 'BCBS',
    authorization_id: 7, auth_number: 'AUTH-987',
    patient_first_name: 'Liam', patient_last_name: 'Morgan', patient_dob: '2018-03-15', patient_gender: 'M',
    patient_address_line1: '456 Oak St', patient_city: 'Fort Lauderdale', patient_state: 'FL', patient_zip: '33301',
  };
  const claimB = {
    id: 102, date_of_service: '2026-11-21', cpt_code: '97155', units: 2,
    billed_amount: 180.50, notes: null,
    patient_initials: 'A.K.', member_id: 'M67890', payer: 'Aetna',
    authorization_id: null, auth_number: null,
    patient_first_name: 'Ava', patient_last_name: 'Khan', patient_dob: '2019-06-22', patient_gender: 'F',
    patient_address_line1: '789 Pine Rd', patient_city: 'Fort Lauderdale', patient_state: 'FL', patient_zip: '33301',
  };
  const edi = build837P({ clinic: CLINIC, provider: PROVIDER, claims: [claimA, claimB] });
  const segs = segmentsOf(edi);
  const stIdx = segs.findIndex((s) => s.startsWith('ST*'));
  const seIdx = segs.findIndex((s) => s.startsWith('SE*'));
  const geIdx = segs.findIndex((s) => s.startsWith('GE*'));
  const ieaIdx = segs.findIndex((s) => s.startsWith('IEA*'));
  check('envelope present in order: ISA, GS, ST, BHT, SE, GE, IEA',
    segs[0].startsWith('ISA*') && segs[1].startsWith('GS*HC*')
    && stIdx === 2 && segs[3].startsWith('BHT*0019*00*')
    && seIdx > stIdx && geIdx === segs.length - 2 && ieaIdx === segs.length - 1);
  check('SE01 equals the segment count from ST through SE inclusive',
    segs[seIdx] === `SE*${seIdx - stIdx + 1}*0001`);
  check('GE01 is 1 and IEA01 is 1',
    segs[geIdx].startsWith('GE*1*') && segs[ieaIdx].startsWith('IEA*1*'));
  check('ISA13 and GS06 control numbers match and derive from today',
    (() => {
      const isa13 = segs[0].split('*')[13];
      const gs06 = segs[1].split('*')[6];
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      return isa13 === gs06 && isa13 === `${today.slice(2)}001`;
    })());
  check('every segment is "~" terminated in the raw text',
    edi.trim().split('\n').every((line) => line.endsWith('~')));

  const has = (prefix) => segs.some((s) => s.startsWith(prefix));
  const find = (prefix) => segs.find((s) => s.startsWith(prefix));
  check('loop 1000A submitter names the clinic',
    has('NM1*41*2*SUNRISE ABA THERAPY'));
  check('loop 1000B receiver is OFFICE ALLY',
    has('NM1*40*2*OFFICE ALLY'));
  check('2010AA carries the real NPI, PRV taxonomy and REF*EI tax ID',
    has('NM1*85*2*SUNRISE ABA THERAPY*****XX*1234567890')
    && has('PRV*BI*PXC*103K00000X') && has('REF*EI*123456789'));
  check('2010BA carries the real patient name (last + first), DOB + gender, and address',
    has('NM1*IL*1*MORGAN*LIAM****MI*M12345') && has('NM1*IL*1*KHAN*AVA****MI*M67890')
    && has('DMG*D8*20180315*M') && has('DMG*D8*20190622*F')
    && has('N3*456 OAK ST') && has('N3*789 PINE RD'));
  check('2010BB carries the real payer for each claim',
    has('NM1*PR*2*BCBS') && has('NM1*PR*2*AETNA'));
  check('2300 CLM carries the real billed amount and POS',
    has('CLM*101*240.00***12:B:1*Y*A*Y*Y') && has('CLM*102*180.50***11:B:1*Y*A*Y*Y'));
  check('2400 DTP carries the real dates of service (Loop 2300 has no DTP*472 — it is invalid there)',
    has('DTP*472*D8*20261120') && has('DTP*472*D8*20261121'));
  check('2300 HI carries the diagnosis, REF*G1 the auth number (only where linked)',
    has('HI*ABK:F84.0') && has('REF*G1*AUTH-987')
    && segs.filter((s) => s.startsWith('REF*G1*')).length === 1);
  check('2400 SV1 carries CPT + modifier + amount + units; diagnosis pointer is 1 (one diagnosis)',
    has('SV1*HC:97153:HN*240.00*UN*4***1'));
  check('2400 SV1 without markers is CPT-only; diagnosis pointer is 1',
    has('SV1*HC:97155*180.50*UN*2***1'));
  check('money has 2 decimals, no "$", no commas',
    !edi.includes('$') && !/CLM\*\d+\*[\d,]+\.\d{3}/.test(edi));

  // --- notes-marker parser ------------------------------------------------
  check('parseNotesMarkers: "Modifiers: HN, 95" + "POS: 03"',
    JSON.stringify(parseNotesMarkers('Session done. Modifiers: HN, 95. POS: 03')) === JSON.stringify({ modifiers: ['HN', '95'], pos: '03' }));
  check('parseNotesMarkers: singular "Modifier: HN"',
    JSON.stringify(parseNotesMarkers('Modifier: HN')) === JSON.stringify({ modifiers: ['HN'], pos: '11' }));
  check('parseNotesMarkers: word POS "Home" maps to 12',
    parseNotesMarkers('POS: Home').pos === '12');
  check('parseNotesMarkers: no markers -> no modifiers, POS 11',
    JSON.stringify(parseNotesMarkers(null)) === JSON.stringify({ modifiers: [], pos: '11' })
    && JSON.stringify(parseNotesMarkers('plain notes')) === JSON.stringify({ modifiers: [], pos: '11' }));

  // --- provider validation -------------------------------------------------
  check('validateProvider accepts a valid provider set',
    JSON.stringify(validateProvider(PROVIDER)) === JSON.stringify(PROVIDER));
  const badProviders = [
    ['short NPI', { ...PROVIDER, npi: '12345' }, /NPI/],
    ['letters in NPI', { ...PROVIDER, npi: '123456789A' }, /NPI/],
    ['missing NPI', { ...PROVIDER, npi: '' }, /NPI/],
    ['short Tax ID', { ...PROVIDER, taxId: '12345' }, /Tax ID/],
    ['bad taxonomy (too short)', { ...PROVIDER, taxonomy: '103K' }, /Taxonomy/],
    ['bad taxonomy (lowercase ok? no — bad chars)', { ...PROVIDER, taxonomy: '103K00000!' }, /Taxonomy/],
    ['bad diagnosis', { ...PROVIDER, diagnosis: 'XYZ' }, /Diagnosis/],
    ['missing diagnosis', { ...PROVIDER, diagnosis: '' }, /Diagnosis/],
  ];
  for (const [label, prov, re] of badProviders) {
    let threw = false;
    let msg = '';
    try { validateProvider(prov); } catch (e) { threw = true; msg = e.message; }
    check(`validateProvider rejects ${label} with a plain message naming the field`, threw && re.test(msg));
  }
  for (const [label, prov] of [
    ['bad NPI', { ...PROVIDER, npi: '123' }],
    ['bad Tax ID', { ...PROVIDER, taxId: '12' }],
    ['bad taxonomy', { ...PROVIDER, taxonomy: 'BAD' }],
    ['bad diagnosis', { ...PROVIDER, diagnosis: 'NOPE' }],
  ]) {
    let threw = false;
    try { build837P({ clinic: CLINIC, provider: prov, claims: [claimA] }); } catch { threw = true; }
    check(`build837P refuses to build with ${label}`, threw);
  }
  let threwEmpty = false;
  try { build837P({ clinic: CLINIC, provider: PROVIDER, claims: [] }); } catch { threwEmpty = true; }
  check('build837P refuses an empty claim list', threwEmpty);

  // --- route tests (pg-mem + test Express app) ------------------------------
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
  const dbMod = require('../src/db');
  dbMod.setPool(memPool);
  const { migrate } = require('../src/migrate');
  await migrate();
  console.log('[test] migrations applied to in-memory DB');

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/clinics', require('../src/routes/clinics'));
  app.use('/api/clinics/:clinicId', require('../src/routes/billing'));
  app.use((err, req, res, next) => {
    if (err && err.status) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    console.error('[error]', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Something went wrong on the server — please try again.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, path, body, useCookie) {
    const h = { 'Content-Type': 'application/json' };
    if (useCookie) h.Cookie = useCookie;
    const r = await fetch(base + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON (the .837 file) */ }
    return {
      status: r.status, json, text,
      contentType: r.headers.get('content-type'),
      disposition: r.headers.get('content-disposition'),
      setCookie: setCookie ? setCookie.split(';')[0] : null,
    };
  }

  // --- setup: owner + clinic A, clinic B ----------------------------------
  let r = await req('POST', '/api/auth/register', { name: 'Zenvy Owner', email: 'owner@zenvydigitals.online', password: 'password123' });
  check('bootstrap owner created', r.status === 201 && r.json.user.role === 'owner');
  const ownerCookie = r.setCookie;

  r = await req('POST', '/api/clinics', { name: 'Sunrise ABA Therapy', address_line1: '123 Test Ave', city: 'Dallas', state: 'TX', zip: '75201', phone: '2145550100' }, ownerCookie);
  check('platform owner creates clinic A', r.status === 201);
  const clinicA = r.json.clinic.id;

  r = await req('POST', '/api/clinics', { name: 'Other Clinic', address_line1: '456 Test Blvd', city: 'Miami', state: 'FL', zip: '33101', phone: '3055550100' }, ownerCookie);
  check('platform owner creates clinic B', r.status === 201);
  const clinicB = r.json.clinic.id;

  const q = (text, params) => memPool.query(text, params);
  const mkPatient = async (clinicId, initials, payer, memberId, firstName = 'Liam', lastName = 'Morgan') => (await q(
    `INSERT INTO patients (clinic_id, initials, payer, member_id,
       first_name, last_name, date_of_birth, gender,
       address_line1, city, state, zip)
     VALUES ($1, $2, $3, $4, $5, $6, '2018-03-15', 'M',
       '456 Oak St', 'Fort Lauderdale', 'FL', '33301') RETURNING *`,
    [clinicId, initials, payer, memberId, firstName, lastName]
  )).rows[0];
  const mkAuth = async (clinicId, patientId, authNumber) => (await q(
    'INSERT INTO authorizations (clinic_id, patient_id, auth_number, payer) VALUES ($1, $2, $3, $4) RETURNING *',
    [clinicId, patientId, authNumber, 'BCBS']
  )).rows[0];
  const mkClaim = async (clinicId, patientId, authId, status, cpt, units, billed, dos, notes) => (await q(
    `INSERT INTO claims (clinic_id, patient_id, authorization_id, date_of_service, cpt_code,
                         units, billed_amount, status, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [clinicId, patientId, authId, dos, cpt, units, billed, status, notes]
  )).rows[0];

  const pA = await mkPatient(clinicA, 'L.M.', 'BCBS', 'M12345');
  const pA2 = await mkPatient(clinicA, 'A.K.', 'Aetna', 'M67890', 'Ava', 'Khan');
  const authA = await mkAuth(clinicA, pA.id, 'AUTH-987');
  const ready1 = await mkClaim(clinicA, pA.id, authA.id, 'ready', '97153', 4, 240.00, '2026-11-20', 'Modifier: HN, POS: 12');
  const ready2 = await mkClaim(clinicA, pA2.id, null, 'ready', '97155', 2, 180.50, '2026-11-21', null);
  const draft = await mkClaim(clinicA, pA.id, null, 'draft', '97153', 1, 60.00, '2026-11-22', null);
  const pB = await mkPatient(clinicB, 'J.D.', 'BCBS', 'M99999', 'John', 'Doe');
  const otherClinicClaim = await mkClaim(clinicB, pB.id, null, 'ready', '97153', 1, 60.00, '2026-11-20', null);

  const provQs = 'npi=1234567890&taxId=123456789&taxonomy=103K00000X&diagnosis=F84.0';
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  // --- route: happy path ----------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id},${ready2.id}&${provQs}`, undefined, ownerCookie);
  check('ready claims download: 200, text/plain',
    r.status === 200 && /text\/plain/.test(r.contentType || ''));
  check('download is an attachment named zenvy-837p-YYYYMMDD.837',
    r.disposition === `attachment; filename="zenvy-837p-${today}.837"`);
  const dlSegs = segmentsOf(r.text);
  check('downloaded body is a valid 837P with both claims',
    dlSegs[0].startsWith('ISA*') && dlSegs.some((s) => s.startsWith(`CLM*${ready1.id}*240.00`))
    && dlSegs.some((s) => s.startsWith(`CLM*${ready2.id}*180.50`))
    && dlSegs.some((s) => s.startsWith('NM1*IL*1*MORGAN*LIAM****MI*M12345'))
    && dlSegs.some((s) => s.startsWith('NM1*IL*1*KHAN*AVA****MI*M67890'))
    && dlSegs.some((s) => s.startsWith('NM1*85*2*SUNRISE ABA THERAPY*****XX*1234567890'))
    && dlSegs.some((s) => s.startsWith('REF*EI*123456789'))
    && dlSegs.some((s) => s.startsWith('REF*G1*AUTH-987'))
    && dlSegs.some((s) => s.startsWith('SV1*HC:97153:HN*240.00*UN*4***1'))
    && dlSegs.some((s) => s.startsWith('SV1*HC:97155*180.50*UN*2***1')));
  check('downloaded body SE01 count is correct',
    (() => {
      const st = dlSegs.findIndex((s) => s.startsWith('ST*'));
      const se = dlSegs.findIndex((s) => s.startsWith('SE*'));
      return dlSegs[se] === `SE*${se - st + 1}*0001`;
    })());
  check('download audit-logged (entity claim, action edi-837p-download, ids + count, no file content)',
    (await memPool.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE entity = 'claim' AND action = 'edi-837p-download' AND detail::text NOT LIKE '%ISA*%'",
      []
    )).rows[0].n === 1);
  const auditDetail = (await memPool.query(
    "SELECT detail FROM audit_log WHERE action = 'edi-837p-download' ORDER BY id DESC LIMIT 1"
  )).rows[0].detail;
  const detailObj = typeof auditDetail === 'string' ? JSON.parse(auditDetail) : auditDetail;
  check('audit detail carries the claim ids and count',
    JSON.stringify(detailObj.claim_ids) === JSON.stringify([ready1.id, ready2.id]) && detailObj.count === 2);

  // Single-claim download also works.
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready2.id}&${provQs}`, undefined, ownerCookie);
  check('single ready claim downloads (200, one CLM)',
    r.status === 200 && segmentsOf(r.text).filter((s) => s.startsWith('CLM*')).length === 1);

  // --- route: rejections ------------------------------------------------------
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id},${draft.id}&${provQs}`, undefined, ownerCookie);
  check('a draft claim in ids -> 400 naming the claim and the scrubber',
    r.status === 400 && r.json.error.includes(String(draft.id)) && /ready|scrub/i.test(r.json.error));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${otherClinicClaim.id}&${provQs}`, undefined, ownerCookie);
  check("another clinic's claim id -> 400 naming it",
    r.status === 400 && r.json.error.includes(String(otherClinicClaim.id)));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=999999&${provQs}`, undefined, ownerCookie);
  check('an unknown claim id -> 400 naming it',
    r.status === 400 && r.json.error.includes('999999'));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?${provQs}`, undefined, ownerCookie);
  check('missing ids -> 400', r.status === 400 && typeof r.json.error === 'string' && r.json.error.length > 0);
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=abc&${provQs}`, undefined, ownerCookie);
  check('non-numeric id -> 400', r.status === 400 && /abc/.test(r.json.error));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id}&taxId=123456789&taxonomy=103K00000X&diagnosis=F84.0`, undefined, ownerCookie);
  check('missing NPI -> 400 naming NPI',
    r.status === 400 && /NPI/.test(r.json.error));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id}&npi=123&taxId=123456789&taxonomy=103K00000X&diagnosis=F84.0`, undefined, ownerCookie);
  check('invalid NPI -> 400 naming NPI',
    r.status === 400 && /NPI/.test(r.json.error));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id}&npi=1234567890&taxId=12&taxonomy=103K00000X&diagnosis=F84.0`, undefined, ownerCookie);
  check('invalid Tax ID -> 400 naming Tax ID',
    r.status === 400 && /Tax ID/.test(r.json.error));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id}&npi=1234567890&taxId=123456789&taxonomy=BAD&diagnosis=F84.0`, undefined, ownerCookie);
  check('invalid taxonomy -> 400 naming taxonomy',
    r.status === 400 && /Taxonomy/.test(r.json.error));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id}&npi=1234567890&taxId=123456789&taxonomy=103K00000X&diagnosis=NOPE`, undefined, ownerCookie);
  check('invalid diagnosis -> 400 naming diagnosis',
    r.status === 400 && /Diagnosis/.test(r.json.error));
  r = await req('GET', `/api/clinics/${clinicA}/claims/837p?ids=${ready1.id}&${provQs}`);
  check('unauthenticated request -> 401', r.status === 401);

  // The /claims/:id route still works — the 837p route did not swallow it.
  r = await req('GET', `/api/clinics/${clinicA}/claims/${ready1.id}`, undefined, ownerCookie);
  check('GET /claims/:id still returns the single claim (route order intact)',
    r.status === 200 && r.json.claim && r.json.claim.id === ready1.id);

  server.close();
  await memPool.end();
  console.log(`\n[test] PASS — ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test] FAILED:', err.message);
  process.exit(1);
});
