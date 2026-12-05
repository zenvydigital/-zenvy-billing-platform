'use strict';

/**
 * EDI 837P (professional claim) file builder — Pass 15, feature 1.
 *
 * Pure module: no DB, no I/O. It turns scrubbed/ready claims into the
 * X12 837P text a clinic uploads to its clearinghouse (Office Ally /
 * Availity) themselves. This is a FILE DOWNLOAD ONLY — nothing here
 * submits a claim anywhere, and no batch ref here is a live submission.
 *
 * Place of service (POS) map — the code that goes in CLM05 and SV105:
 *   Home 12, Clinic/Office 11, School 03, Telehealth 02.
 * Claims carry no modifier/POS columns; the Timesheet Converter records
 * them in claim notes as "Modifier: HN" / "Modifiers: HN, 95" and
 * "POS: 12", which parseNotesMarkers() reads. Without markers the SV1
 * carries the CPT with no modifiers and POS defaults to 11 (Office).
 *
 * Provider identifiers (NPI, Tax ID, Taxonomy, Diagnosis ICD-10) are
 * NOT stored in the app — the clinic types their own real identifiers
 * in the download dialog and they arrive in `provider`. They are
 * validated, never invented or defaulted.
 */

const POS_MAP = Object.freeze({
  HOME: '12',
  OFFICE: '11',
  CLINIC: '11',
  SCHOOL: '03',
  TELEHEALTH: '02',
});

const NPI_RE = /^\d{10}$/;
const TAX_ID_RE = /^\d{9}$/;
const TAXONOMY_RE = /^[0-9A-Z]{10}$/;
const DIAGNOSIS_RE = /^[A-TV-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/;

/**
 * Validate the provider identifiers the clinic typed in.
 * Returns a clean { npi, taxId, taxonomy, diagnosis } copy.
 * Throws a plain-language Error naming the bad field — never defaults.
 */
function validateProvider(provider) {
  const p = provider || {};
  const npi = String(p.npi || '').trim();
  if (!npi) {
    throw new Error('Billing NPI is empty — type your 10-digit NPI in the Billing NPI field, then try again.');
  }
  if (!NPI_RE.test(npi)) {
    throw new Error('NPI must be exactly 10 digits — check the NPI you entered and try again.');
  }
  const taxId = String(p.taxId || '').trim();
  if (!taxId) {
    throw new Error('Tax ID is empty — type your 9-digit Tax ID (EIN) in the Tax ID field, then try again.');
  }
  if (!TAX_ID_RE.test(taxId)) {
    throw new Error('Tax ID must be exactly 9 digits — check the Tax ID (EIN) you entered and try again.');
  }
  const taxonomy = String(p.taxonomy || '').trim().toUpperCase();
  if (!taxonomy) {
    throw new Error('Taxonomy is empty — type your 10-letter/digit taxonomy code in the Taxonomy field, then try again.');
  }
  if (!TAXONOMY_RE.test(taxonomy)) {
    throw new Error('Taxonomy must be 10 letters or digits (for example 103K00000X) — check the taxonomy code you entered and try again.');
  }
  const diagnosis = String(p.diagnosis || '').trim().toUpperCase();
  if (!diagnosis) {
    throw new Error('Diagnosis is empty — type the ICD-10 diagnosis code in the Diagnosis field, then try again.');
  }
  if (!DIAGNOSIS_RE.test(diagnosis)) {
    throw new Error('Diagnosis must be a valid ICD-10 code (for example F84.0) — check the diagnosis code you entered and try again.');
  }
  return { npi, taxId, taxonomy, diagnosis };
}

/**
 * Read the Timesheet Converter markers out of claim notes.
 *   "Modifier: HN" / "Modifiers: HN, 95"  -> modifiers ['HN', '95']
 *   "POS: 12" (or "POS: Home")            -> pos '12'
 * Anything absent falls back to no modifiers and POS 11 (Office).
 */
function parseNotesMarkers(notes) {
  const text = String(notes || '');
  // POS first — and strip its marker out, so "POS: 12" is never misread
  // as a second modifier ("PO") by the modifier pattern below.
  let pos = '11';
  const posMatch = text.match(/POS\s*:\s*([A-Za-z0-9]+)/i);
  let rest = text;
  if (posMatch) {
    const raw = posMatch[1].trim().toUpperCase();
    if (/^\d{2}$/.test(raw)) pos = raw;
    else if (POS_MAP[raw]) pos = POS_MAP[raw];
    rest = text.replace(posMatch[0], ' ');
  }
  const modifiers = [];
  const modMatch = rest.match(/modifiers?\s*:\s*([A-Za-z0-9]{2}(?:\s*,\s*[A-Za-z0-9]{2})*)/i);
  if (modMatch) {
    for (const m of modMatch[1].split(',')) {
      const code = m.trim().toUpperCase();
      if (/^[A-Z0-9]{2}$/.test(code) && !modifiers.includes(code)) modifiers.push(code);
    }
  }
  return { modifiers, pos };
}

/** Money as dollars with 2 decimals — no "$", no commas. */
function formatMoney(v) {
  const n = Number(v);
  return (Number.isFinite(n) ? n : 0).toFixed(2);
}

/** A Date / 'YYYY-MM-DD' / timestamp value as YYYYMMDD. */
function formatDate(v) {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10).replace(/-/g, '');
  return String(v).slice(0, 10).replace(/-/g, '');
}

/** Today as YYYYMMDD (UTC). */
function todayStamp() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

/** Strip anything that would break X12 parsing; uppercase, single spaces. */
function x12(value, maxLen) {
  let s = String(value === null || value === undefined ? '' : value)
    .toUpperCase()
    .replace(/[*~:^\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s;
}

function padRight(s, len) {
  return String(s).padEnd(len, ' ').slice(0, len);
}

/**
 * Build the 837P text for one or more ready claims.
 *
 * @param {Object} args
 * @param {Object} args.clinic   — { name, city?, state? } (billing provider)
 * @param {Object} args.provider — { npi, taxId, taxonomy, diagnosis }
 * @param {Array}  args.claims   — each { id, date_of_service, cpt_code,
 *   units, billed_amount, notes?, patient_initials, member_id, payer?,
 *   authorization_id?, auth_number?, payerId? }
 * @param {Object} [args.receiver] — Loop 1000B receiver { name, id }.
 *   Defaults to Office Ally (the download path). For a Stedi API
 *   submission pass the PAYER { name, id } — Stedi's own example puts
 *   the payer in 1000B, and Stedi routes on the payer ID.
 * @param {Object} [args.interchange] — ISA/GS envelope { receiverId,
 *   usage }. Defaults to { receiverId: 'OFFICEALLY', usage: 'P' }.
 *   For Stedi pass { receiverId: 'STEDITEST', usage: 'T' } (sandbox)
 *   or { receiverId: 'STEDI', usage: 'P' } (production). Stedi
 *   regenerates ISA/GS for API submissions, but the values must still
 *   conform — and ISA15 'T' is how a test file is marked.
 * @param {string} [args.payerId] — legacy alias, ignored; the payer ID
 *   override lives per claim (claim.payerId) because one file can hold
 *   several payers. When a claim carries payerId it replaces the
 *   name-derived 2010BB NM109 (which is NOT a real payer ID — a
 *   payer name squished together is not routable). A Stedi submission
 *   MUST pass a real Stedi payer ID per claim.
 * @returns {string} X12 text, one segment per line, '~' terminated.
 */
function build837P({ clinic, provider, claims, receiver, interchange }) {
  const prov = validateProvider(provider);
  if (!clinic || !String(clinic.name || '').trim()) {
    throw new Error('Clinic name is required to build the 837P file.');
  }
  if (!Array.isArray(claims) || claims.length === 0) {
    throw new Error('At least one claim is required to build the 837P file.');
  }

  const date = todayStamp();
  const time = new Date().toISOString().slice(11, 19).replace(/:/g, '');
  // Control numbers derived from the date: 9 digits, e.g. 261204001.
  const control = `${date.slice(2)}001`;
  const clinicName = x12(clinic.name, 35) || 'CLINIC';
  // Billing provider address (Loop 2010AA): N3 + N4 are REQUIRED by
  // the 837P spec. The old code emitted an invalid N1*PE segment here
  // instead, and Stedi refused every submission ("Unexpected segment
  // N1: segment N3 is the next required segment"). If the clinic has
  // not filled in its billing address yet, fail with a plain message
  // naming Settings — never send a file Stedi will reject.
  const street = x12(clinic.address_line1 || '', 55);
  const city = x12(clinic.city || '', 30);
  const state = x12(clinic.state || '', 2);
  const zip = String(clinic.zip || '').replace(/\D/g, '').slice(0, 9);
  if (!street || !city || !state || zip.length < 5) {
    throw new Error('Add your clinic\u2019s billing address (street, city, state, ZIP) in Settings before building or submitting an 837P — the billing provider address is required in Loop 2010AA.');
  }
  // Interchange envelope (ISA/GS): who the file is going to, and
  // whether it is test (T) or production (P) data.
  const interchangeReceiverId = x12((interchange && interchange.receiverId) || 'OFFICEALLY', 15) || 'OFFICEALLY';
  const interchangeUsage = ((interchange && interchange.usage) || 'P').toUpperCase() === 'T' ? 'T' : 'P';
  // Loop 1000B receiver: the clearinghouse for the download path, the
  // payer itself for a Stedi API submission (Stedi's own example).
  const receiverName = x12((receiver && receiver.name) || 'OFFICE ALLY', 35) || 'OFFICE ALLY';
  const receiverId = x12((receiver && receiver.id) || 'OFFICEALLY', 15) || 'OFFICEALLY';

  const body = []; // ST ... SE (SE appended last, once counted)
  body.push(`ST*837*0001*005010X222A1`);
  body.push(`BHT*0019*00*${date}001*${date}*${time}*CH`);
  // Loop 1000A — submitter (the clinic). Stedi requires at least one
  // PER (submitter contact) segment here — without it the file is
  // refused ("Segment PER has fewer than the minimum of 1 items").
  // NM1 ID qualifier (NM108) + ID (NM109): for an ORGANIZATION (entity
  // type 2) the name is a single field (NM103), so FIVE stars separate
  // it from the qualifier; for a PERSON (entity type 1, NM1*IL) there
  // are two name fields (last NM103 + first NM104), so FOUR stars.
  // Getting this wrong puts the qualifier in NM107 ("not used") and
  // the ID in NM108 ("must equal 46") and Stedi rejects the file.
  body.push(`NM1*41*2*${clinicName}*****46*ZENVY`);
  const contactPhone = String(clinic.phone || '').replace(/\D/g, '').slice(0, 15);
  body.push(contactPhone ? `PER*IC*${clinicName}*TE*${contactPhone}` : `PER*IC*${clinicName}`);
  // Loop 1000B — receiver (the clearinghouse for the download path;
  // the payer itself for a Stedi API submission).
  body.push(`NM1*40*2*${receiverName}*****46*${receiverId}`);

  let hl = 0;
  for (const claim of claims) {
    const markers = parseNotesMarkers(claim.notes);
    const pos = markers.pos;
    const dos = formatDate(claim.date_of_service);
    const amount = formatMoney(claim.billed_amount);
    const units = Number(claim.units) || 0;
    const cpt = String(claim.cpt_code || '').trim().toUpperCase();
    const sv1Composite = ['HC', cpt, ...markers.modifiers].join(':');
    const payer = x12(claim.payer || claim.patient_payer || 'UNKNOWN PAYER', 35);
    // Loop 2010BB payer ID: a real Stedi payer ID when the caller
    // passed one (claim.payerId); otherwise the name-derived id, which
    // is only good enough for the download file, never for routing.
    const payerId = x12(claim.payerId || '', 80) || payer.replace(/\s+/g, '') || 'UNKNOWN';
    const initials = x12(claim.patient_initials || '', 35) || 'UNKNOWN';
    const memberId = x12(claim.member_id || '', 30) || 'UNKNOWN';
    // Subscriber demographics (Loop 2000B): the patient IS the
    // subscriber (SBR02 = 18), so the payer requires first + last name
    // (NM1*IL), date of birth + gender (DMG) and address (N3 + N4).
    // Without them Stedi rejects the file ("date of birth and gender
    // are both missing", "Missing First Name", "Missing subscriber
    // address and/or demographics") — fail here with a plain message
    // naming the patient and the missing fields, never send a file
    // Stedi will reject.
    const firstName = x12(claim.patient_first_name || '', 35);
    const lastName = x12(claim.patient_last_name || '', 35);
    const dob = formatDate(claim.patient_dob || claim.patient_date_of_birth || '');
    const gender = String(claim.patient_gender || '').trim().toUpperCase();
    const patStreet = x12(claim.patient_address_line1 || '', 55);
    const patCity = x12(claim.patient_city || '', 30);
    const patState = x12(claim.patient_state || '', 2);
    const patZip = String(claim.patient_zip || '').replace(/\D/g, '').slice(0, 9);
    const missingDemo = [];
    if (!firstName) missingDemo.push('first name');
    if (!lastName) missingDemo.push('last name');
    if (!dob) missingDemo.push('date of birth');
    if (!['M', 'F', 'U'].includes(gender)) missingDemo.push('gender');
    if (!patStreet || !patCity || !patState || patZip.length < 5) missingDemo.push('address (street, city, state, ZIP)');
    if (missingDemo.length > 0) {
      throw new Error(`Patient ${initials} is missing ${missingDemo.join(', ')} — add them on the patient record before building or submitting an 837P. The payer requires the subscriber's name, date of birth, gender and address.`);
    }

    // Loop 2000A — billing provider. PRV*BI (specialty) sits right
    // after HL, BEFORE Loop 2010AA (NM1*85, N3, N4, REF*EI) — putting
    // PRV after N4/REF makes Stedi reject it ("segments not defined
    // in the guide" at PRV, and Loop 2000B then reads as missing).
    // N3 + N4 are REQUIRED in 2010AA (the old N1*PE was invalid).
    hl += 1;
    body.push(`HL*${hl}**20*1`);
    body.push(`PRV*BI*PXC*${prov.taxonomy}`);
    body.push(`NM1*85*2*${clinicName}*****XX*${prov.npi}`);
    body.push(`N3*${street}`);
    body.push(`N4*${city}*${state}*${zip}`);
    body.push(`REF*EI*${prov.taxId}`);
    // Loop 2000B — subscriber (the patient). NM1*IL carries last +
    // first name (entity type 1 = person — a first name is required).
    // ORDER in Loop 2010BA: NM1, N3, N4, THEN DMG — DMG before N3
    // makes Stedi read Loop 2010BB as missing ("Loop 2010BB has fewer
    // than the minimum of 1 items"). Initials are NOT enough — the
    // payer needs the real identity to adjudicate the claim.
    hl += 1;
    body.push(`HL*${hl}*${hl - 1}*22*0`);
    body.push(`SBR*P*18**${payer}*****CI`);
    body.push(`NM1*IL*1*${lastName}*${firstName}****MI*${memberId}`);
    body.push(`N3*${patStreet}`);
    body.push(`N4*${patCity}*${patState}*${patZip}`);
    body.push(`DMG*D8*${dob}*${gender}`);
    body.push(`NM1*PR*2*${payer}*****PI*${payerId}`);
    // Loop 2300 — claim. ORDER matters: in Loop 2300 the REF segment
    // (prior authorization, G1) comes BEFORE the HI diagnosis segment.
    // The old code pushed HI first and REF*G1 after it — Stedi's parser
    // then could not find Loop 2400 at all ("Loop 2400 has fewer than
    // the minimum of 1 items"), even though LX/SV1/DTP were all present.
    // NO DTP here: DTP*472 (service date) is only valid in Loop 2400 —
    // in Loop 2300 Stedi rejects it ("Element DTP-01 must equal
    // '050'/'444'/...; value found was '472'"). The service date is
    // already on the 2400 line below.
    body.push(`CLM*${claim.id}*${amount}***${pos}:B:1*Y*A*Y*Y`);
    if (claim.authorization_id && claim.auth_number) {
      body.push(`REF*G1*${x12(claim.auth_number, 30)}`);
    }
    body.push(`HI*ABK:${prov.diagnosis}`);
    // Loop 2400 — service line. The diagnosis pointer (SV107) points
    // at the HI diagnosis list — this app carries exactly ONE diagnosis
    // (F84.0 etc.), so it is always "1". The old code put ${pos} (the
    // place-of-service code, e.g. "11") here, and Stedi rejected it:
    // "The Diagnosis Pointer(s) of 11 on line 1 is/are invalid."
    body.push(`LX*1`);
    body.push(`SV1*${sv1Composite}*${amount}*UN*${units}***1`);
    body.push(`DTP*472*D8*${dos}`);
  }

  // SE01 counts every segment from ST through SE, inclusive.
  const seCount = body.length + 1;
  body.push(`SE*${seCount}*0001`);

  const segments = [
    // ISA is a FIXED 106-character segment (105 data + terminator).
    // ISA15 (usage T/P) and ISA16 (component separator ":") are TWO
    // separate elements — the old template merged them into "T:" (one
    // missing "*" made the ISA 105 chars and Stedi rejected every
    // submission as MALFORMED_X12). The "*" before ":" is load-bearing.
    `ISA*00*${' '.repeat(10)}*00*${' '.repeat(10)}*ZZ*${padRight('ZENVY', 15)}*ZZ*${padRight(interchangeReceiverId, 15)}*${date.slice(2)}*${time.slice(0, 4)}*^*00501*${control}*0*${interchangeUsage}*:`,
    `GS*HC*ZENVY*${interchangeReceiverId}*${date}*${time}*${control}*X*005010X222A1`,
    ...body,
    `GE*1*${control}`,
    `IEA*1*${control}`,
  ];
  return segments.map((s) => `${s}~`).join('\n') + '\n';
}

module.exports = {
  build837P,
  validateProvider,
  parseNotesMarkers,
  formatMoney,
  formatDate,
  POS_MAP,
};
