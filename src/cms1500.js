'use strict';

/**
 * CMS-1500 claim-form PDF (Pass 17, completeness).
 *
 * Pure module: no dependency, no DB, no I/O. It turns ONE ready claim
 * into a printable CMS-1500 (02/12) claim-form PDF. This is a DATA
 * RENDERING of the form — a clean, printable claim form with every
 * CMS-1500 field populated from real Zenvy records — not a
 * pixel-perfect replica of the official pre-printed red form. The PDF
 * says so on its face, so nobody mistakes it for the official form.
 *
 * Provider identifiers (NPI, Tax ID, Taxonomy, Diagnosis ICD-10) are
 * NOT stored in the app — the clinic types their own real identifiers
 * in the download dialog and they arrive in `provider`, validated by
 * the same validateProvider() the 837P download uses (src/edi837p.js).
 * Nothing is invented or defaulted. Patient data is initials-only, as
 * everywhere in the app; fields the app never stores (date of birth,
 * street address) are left blank and labelled "not on file".
 *
 * The PDF writer is minimal and dependency-free: uncompressed content
 * stream, Helvetica / Helvetica-Bold (Type1 base fonts, no embedding),
 * a correct xref table. Keep it that way — a new PDF dependency is a
 * Vercel ESM risk (see src/routes/push.js for the web-push lesson).
 */

const { validateProvider, parseNotesMarkers, formatMoney } = require('./edi837p');

const PAGE_W = 612; // US Letter
const PAGE_H = 792;
const MARGIN = 36;

/** Escape a string for a PDF literal: backslash, parens, non-ASCII. */
function pdfText(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/** Minimal PDF document builder (single page, Letter). */
function buildPdf(contentStream) {
  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
  objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`;
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';
  objects[6] = `<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\nstream\n${contentStream}\nendstream`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 1; i <= 6; i += 1) {
    offsets[i] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(pdf, 'latin1');
  pdf += 'xref\n0 7\n';
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= 6; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + xrefAt + '\n%%EOF\n';
  return Buffer.from(pdf, 'latin1');
}

/**
 * Content-stream drawing helpers. Coordinates are PDF points from the
 * bottom-left; y is converted from "down from the top" for readability.
 */
function makeCanvas() {
  const ops = [];
  const y = (down) => PAGE_H - down;
  return {
    ops,
    text(x, down, str, size = 10, bold = false) {
      if (!String(str || '').trim()) return;
      ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(1)} ${y(down).toFixed(1)} Td (${pdfText(str)}) Tj ET`);
    },
    line(x1, d1, x2, d2, width = 0.6) {
      ops.push(`${width} w ${x1.toFixed(1)} ${y(d1).toFixed(1)} m ${x2.toFixed(1)} ${y(d2).toFixed(1)} l S`);
    },
    rect(x, down, w, h, width = 0.6) {
      ops.push(`${width} w ${x.toFixed(1)} ${y(down + h).toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re S`);
    },
    toString() {
      return ops.join('\n');
    },
  };
}

/** 'YYYY-MM-DD' → 'MM/DD/YYYY' (CMS-1500 box 24A format). */
function usDate(v) {
  if (!v) return '';
  const s = String(v).slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : s;
}

/** Money as $1,234.56. */
function money(v) {
  const n = Number(v);
  return `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

/**
 * Build the CMS-1500 PDF for one claim.
 *
 * @param {Object} args
 * @param {Object} args.clinic   — { name, city?, state? } (billing provider)
 * @param {Object} args.provider — { npi, taxId, taxonomy, diagnosis }
 * @param {Object} args.claim    — { id, date_of_service, cpt_code, units,
 *   billed_amount, paid_amount, notes?, patient_initials, member_id,
 *   payer?, authorization_id?, auth_number? }
 * @returns {Buffer} PDF bytes.
 */
function buildCms1500({ clinic, provider, claim }) {
  const prov = validateProvider(provider);
  if (!clinic || !String(clinic.name || '').trim()) {
    throw new Error('Clinic name is required to build the CMS-1500 PDF.');
  }
  if (!claim || !claim.id) {
    throw new Error('A claim is required to build the CMS-1500 PDF.');
  }
  const markers = parseNotesMarkers(claim.notes);
  const cpt = String(claim.cpt_code || '').trim().toUpperCase();
  const dos = usDate(claim.date_of_service);
  const billed = Number(claim.billed_amount) || 0;
  const paid = Number(claim.paid_amount) || 0;
  const balance = billed - paid;
  const facility = [clinic.name, [clinic.city, clinic.state].filter(Boolean).join(', ')].filter(Boolean).join(' — ');
  const today = new Date().toISOString().slice(0, 10);

  const c = makeCanvas();
  const x0 = MARGIN;
  const x1 = PAGE_W - MARGIN;
  const colW = (x1 - x0 - 12) / 2;

  // --- header ------------------------------------------------------------
  c.text(x0, 48, 'CMS-1500 (02/12)', 16, true);
  c.text(x0, 66, 'Health Insurance Claim Form', 11, true);
  c.text(x1 - 180, 48, `Claim #${claim.id}`, 11, true);
  c.text(x1 - 180, 66, `Generated ${today}`, 10);
  c.line(x0, 76, x1, 76, 1);
  c.text(x0, 92, 'Generated by Zenvy Billing Platform from the clinic\u2019s own records. Patient shown by initials only,', 9);
  c.text(x0, 104, 'per clinic privacy policy. Diagnosis, NPI, Tax ID and taxonomy are as entered by the clinic for this download.', 9);
  c.text(x0, 116, 'This is a data rendering of the CMS-1500 (02/12) form — not an official pre-printed form. Verify all fields before filing.', 9);

  // --- field box helper --------------------------------------------------
  // Draws a labelled box: "21  Diagnosis" on top, value below.
  let rowY = 132;
  function fieldBox(x, w, label, value) {
    c.rect(x, rowY, w, 34);
    c.text(x + 6, rowY + 11, label, 8, true);
    c.text(x + 6, rowY + 26, value || '', 11);
  }
  function section(title) {
    rowY += 12;
    c.text(x0, rowY, title, 10, true);
    rowY += 6;
  }

  // --- insured / patient --------------------------------------------------
  section('Insured & patient');
  fieldBox(x0, colW, '1a  Insured\u2019s ID number', claim.member_id || '');
  fieldBox(x0 + colW + 12, colW, '2  Patient\u2019s name (initials only)', claim.patient_initials || '');
  rowY += 40;
  fieldBox(x0, colW, '3  Patient\u2019s birth date / sex', 'Not on file — date of birth is never stored');
  fieldBox(x0 + colW + 12, colW, '4  Insured\u2019s name (initials only)', claim.patient_initials || '');
  rowY += 40;
  fieldBox(x0, colW, '5  Patient\u2019s address', 'Not on file');
  fieldBox(x0 + colW + 12, colW, '11  Insured\u2019s policy / group (payer)', claim.payer || claim.patient_payer || '');
  rowY += 40;

  // --- diagnosis / authorization ------------------------------------------
  section('Diagnosis & authorization');
  fieldBox(x0, colW, '21  Diagnosis (ICD-10)', prov.diagnosis);
  fieldBox(x0 + colW + 12, colW, '23  Prior authorization number', claim.auth_number || '');
  rowY += 40;

  // --- service line -------------------------------------------------------
  section('24  Service line');
  const sw = (x1 - x0 - 5 * 8) / 6;
  fieldBox(x0, sw, '24A  Date of service', dos);
  fieldBox(x0 + (sw + 8), sw, '24B  Place of service', markers.pos);
  fieldBox(x0 + (sw + 8) * 2, sw, '24D  CPT + modifiers', [cpt, ...markers.modifiers].join(':'));
  fieldBox(x0 + (sw + 8) * 3, sw, '24E  Dx pointer', 'A');
  fieldBox(x0 + (sw + 8) * 4, sw, '24F  Charges', formatMoney(billed));
  fieldBox(x0 + (sw + 8) * 5, sw, '24G  Units', String(Number(claim.units) || 0));
  rowY += 40;

  // --- charges -------------------------------------------------------------
  section('Charges');
  fieldBox(x0, colW, '25  Federal Tax ID (EIN)', prov.taxId);
  fieldBox(x0 + colW + 12, colW, '28  Total charge', money(billed));
  rowY += 40;
  fieldBox(x0, colW, '29  Amount paid', money(paid));
  fieldBox(x0 + colW + 12, colW, '30  Balance due', money(balance));
  rowY += 40;

  // --- providers -----------------------------------------------------------
  section('Providers');
  fieldBox(x0, colW, '32  Service facility', facility);
  fieldBox(x0 + colW + 12, colW, '33  Billing provider', facility);
  rowY += 40;
  fieldBox(x0, colW, '33a  Billing provider NPI', prov.npi);
  fieldBox(x0 + colW + 12, colW, '33b  Taxonomy', prov.taxonomy);
  rowY += 40;

  // --- footer --------------------------------------------------------------
  rowY += 14;
  c.line(x0, rowY, x1, rowY, 0.6);
  c.text(x0, rowY + 14, 'Notes: units are 15-minute units (1 unit = 15 min). Modifiers and place of service come from the claim\u2019s', 9);
  c.text(x0, rowY + 26, 'timesheet markers where present; without markers the place of service defaults to 11 (Office).', 9);
  c.text(x0, rowY + 42, `Zenvy Billing Platform — claim #${claim.id} — generated ${today}.`, 9);

  return buildPdf(c.toString());
}

module.exports = { buildCms1500, buildPdf, pdfText, usDate };
