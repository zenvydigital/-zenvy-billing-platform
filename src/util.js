'use strict';

/**
 * Shared helpers: errors, validation, dates, money, merge-updates, CSV parsing.
 *
 * Two rules from the artifact's verified bug fixes live here and are used by
 * every route:
 *   1. Partial updates MERGE with stored values — an omitted field is never
 *      blanked (applyMerge).
 *   2. Patients are stored by INITIALS ONLY — full names are rejected
 *      (initialsError), as is any date of birth.
 */

const ABA_CPTS = new Set(['97151', '97152', '97153', '97154', '97155', '97156', '97157', '97158']);

/**
 * 2027 ABA CPT set (AMA 2027, effective 1 January 2027 — verified against
 * the ABA Coding Coalition crosswalk and the AMA 2027 code set as reported
 * by Praxis Notes, Acuity News, Motivity and ASP-RCM, all four agreeing):
 *   - SIX new codes: 97148, +97149 (add-on), 97159, +97160 (add-on),
 *     97173, 97180. The family grows from 10 codes to 14, all Category I.
 *   - 97155 SPLITS: it now means ONLY "QHP directing a technician with
 *     analysis". A QHP treating the patient directly moves to NEW 97173.
 *   - 97180 (NEW): QHP non-face-to-face work (data review, protocol
 *     changes, technician training) — 15-minute units, reported ONCE A
 *     WEEK by aggregating the prior 7 days into one claim line.
 *   - 0362T → 97148 (+97149 for technicians 3–5); 0373T → 97159 (+97160).
 *     The two Category III codes are DELETED with NO grace period — they
 *     cannot be billed for any date of service on or after 1 Jan 2027.
 *   - 97151–97158 are REVISED (wording only, same numbers): 97151 says
 *     "caregiver(s)"; 97152/97153/97154 drop "under the direction of";
 *     97154 loses the 8-patient group maximum; 97151 is not reported on
 *     the same day as 97180.
 *   - Every payer sets its own rate and load date for the new codes —
 *     Zenvy never invents a rate. The scrubber only checks that the code
 *     itself is valid for the date of service.
 */
const CPT_2027_EFFECTIVE = '2027-01-01';
const ABA_CPTS_2027 = new Set([
  '97148', '97149', '97151', '97152', '97153', '97154', '97155', '97156',
  '97157', '97158', '97159', '97160', '97173', '97180',
]);
/** Add-on codes: only ever billed with their base code. */
const ABA_CPT_ADDONS_2027 = new Map([['97149', '97148'], ['97160', '97159']]);
/** Category III codes deleted 1 Jan 2027, with their Category I replacements. */
const DELETED_CPTS_2027 = new Map([
  ['0362T', '97148 (add +97149 for technicians 3–5)'],
  ['0373T', '97159 (add +97160 for technicians 3–5)'],
]);

/**
 * Open AR — the ONE definition used everywhere (dashboard, AR aging,
 * weekly report, locations summary, Clinic Portal, CSV AR export).
 * A claim is open AR once it has been submitted and is still unpaid:
 * submitted, partial or denied. Draft / ready claims are NOT open AR
 * yet — no payer owes anything until the claim goes out; their balance
 * is reported separately as "draft claims awaiting submission" so no
 * dollar ever disappears. (Pass 7 reconciliation fix: the dashboard
 * used to count drafts as Open AR while AR aging did not, so the two
 * screens disagreed by the draft total.)
 */
const OPEN_AR_STATUSES = ['submitted', 'partial', 'denied'];
/** SQL fragment for the shared definition: `status IN ('submitted', 'partial', 'denied')`. */
const OPEN_AR_SQL = `status IN ('submitted', 'partial', 'denied')`;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** initials must be 1–10 chars, letters/dots/hyphens only, never a full name. */
function initialsError(value, label = 'Initials') {
  if (typeof value !== 'string' || !value.trim()) return `${label} are required — use initials only (e.g. A.B.).`;
  const v = value.trim();
  if (/\s/.test(v)) return `${label} must be initials only (e.g. A.B.) — never full names.`;
  if (v.length > 10) return `${label} must be 10 characters or fewer — use initials only (e.g. A.B.).`;
  if (!/^[A-Za-z][A-Za-z.\-']*$/.test(v)) {
    return `${label} may only contain letters, dots and hyphens (e.g. A.B.).`;
  }
  return null;
}

function isValidCpt(code) {
  return typeof code === 'string' && ABA_CPTS.has(code.trim());
}

/** Valid in the 2027 set (14 codes, effective 1 Jan 2027). */
function isValidCpt2027(code) {
  return typeof code === 'string' && ABA_CPTS_2027.has(code.trim().toUpperCase());
}

/** Valid in EITHER set — for configuration with no date of service
 *  (fee schedules, payer rules): a clinic may set rates/rules for 2027
 *  codes in advance. Never used to approve a claim on its own. */
function isValidCptAny(code) {
  if (typeof code !== 'string') return false;
  const c = code.trim().toUpperCase();
  return ABA_CPTS.has(c) || ABA_CPTS_2027.has(c);
}

/** A Category III code deleted on 1 Jan 2027 (0362T / 0373T). */
function isDeletedCpt2027(code) {
  return typeof code === 'string' && DELETED_CPTS_2027.has(code.trim().toUpperCase());
}

/** Replacement note for a deleted 2027 code, or null. */
function cptReplacement2027(code) {
  if (typeof code !== 'string') return null;
  return DELETED_CPTS_2027.get(code.trim().toUpperCase()) || null;
}

/**
 * Date-aware CPT validity: the code set that applies is decided by the
 * DATE OF SERVICE, not by today. A claim for 30 Dec 2026 uses the 2026
 * set; a claim for 2 Jan 2027 uses the 2027 set. Dates compare
 * lexicographically as YYYY-MM-DD. A missing/invalid DOS falls back to
 * the 2026 set (the claim cannot be scrubbed without a DOS anyway).
 */
function isValidCptForDate(code, dateOfService) {
  if (typeof code !== 'string') return false;
  const c = code.trim().toUpperCase();
  const dos = typeof dateOfService === 'string' ? dateOfService.slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(dos) && dos >= CPT_2027_EFFECTIVE) return ABA_CPTS_2027.has(c);
  return ABA_CPTS.has(c);
}

function toMoney(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toInt(v, fallback = 0) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Normalise a DATE / timestamp value to 'YYYY-MM-DD' (or null). */
function isoDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

/** Whole days from today (UTC) until the given date. Negative = past. */
function daysUntil(dateStr) {
  if (!dateStr) return null;
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const target = new Date(`${isoDate(dateStr)}T00:00:00Z`);
  return Math.round((target.getTime() - today.getTime()) / 86400000);
}

/** pg returns JSONB as an object; pg-mem may return a string — normalise. */
function asJson(v, fallback) {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return fallback;
    }
  }
  return v;
}

/** Serialise a row for JSON: dates → YYYY-MM-DD, numerics → numbers. */
function cleanRow(row, moneyFields = [], dateFields = []) {
  if (!row) return row;
  const out = { ...row };
  for (const f of moneyFields) if (out[f] !== undefined && out[f] !== null) out[f] = Number(out[f]);
  for (const f of dateFields) if (out[f] !== undefined) out[f] = isoDate(out[f]);
  if (out.scrub_errors !== undefined) out.scrub_errors = asJson(out.scrub_errors, []);
  if (out.risk_factors !== undefined) out.risk_factors = asJson(out.risk_factors, []);
  if (out.items !== undefined) out.items = asJson(out.items, []);
  if (out.detail !== undefined) out.detail = asJson(out.detail, {});
  if (out.result !== undefined) out.result = asJson(out.result, {});
  if (out.created_at) out.created_at = new Date(out.created_at).toISOString();
  if (out.updated_at) out.updated_at = new Date(out.updated_at).toISOString();
  return out;
}

/**
 * Partial update that MERGES with the stored row: only fields present in
 * `body` (and whitelisted in `allowed`) are written; everything else keeps
 * its stored value. Returns the updated row. Never blanks omitted fields.
 */
async function applyMerge(q, table, row, allowed, body) {
  const sets = [];
  const params = [row.id];
  let i = 2;
  for (const f of allowed) {
    if (body[f] !== undefined) {
      sets.push(`${f} = $${i}`);
      params.push(body[f]);
      i += 1;
    }
  }
  if (sets.length === 0) return row;
  sets.push('updated_at = now()');
  const { rows } = await q(
    `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    params
  );
  return rows[0];
}

/** Minimal CSV parser (handles quoted fields + commas inside quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') pushField();
    else if (c === '\n') pushRow();
    else if (c === '\r') { /* skip */ }
    else field += c;
  }
  if (field !== '' || row.length > 0) pushRow();
  const nonEmpty = rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  if (nonEmpty.length === 0) return [];
  const headers = nonEmpty[0].map((h) => String(h).trim());
  return nonEmpty.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = r[idx] !== undefined ? String(r[idx]).trim() : ''; });
    return obj;
  });
}

function toCsv(headers, rows) {
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(esc).join(',')];
  for (const r of rows) lines.push(headers.map((h) => esc(r[h])).join(','));
  return lines.join('\n');
}

module.exports = {
  ABA_CPTS,
  ABA_CPTS_2027,
  ABA_CPT_ADDONS_2027,
  DELETED_CPTS_2027,
  CPT_2027_EFFECTIVE,
  OPEN_AR_STATUSES,
  OPEN_AR_SQL,
  ApiError,
  initialsError,
  isValidCpt,
  isValidCpt2027,
  isValidCptAny,
  isDeletedCpt2027,
  cptReplacement2027,
  isValidCptForDate,
  toMoney,
  toInt,
  isoDate,
  daysUntil,
  asJson,
  cleanRow,
  applyMerge,
  parseCsv,
  toCsv,
};
