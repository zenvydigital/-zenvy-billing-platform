'use strict';

/**
 * Self-serve Free AR Audit (Pass 12, catalog #41).
 *
 * A clinic uploads its aging report (CSV text or JSON rows) and gets an
 * instant report: where the money is stuck (aging buckets), which payers
 * hold the most, the oldest items in follow-up order, and which claims
 * are denied. The same report can be built from the clinic's own live
 * data (claims + denials + ERA) — same output shape, `source` says
 * which one it came from.
 *
 * HONESTY RULES (never invent numbers):
 *   - Every figure is computed from the rows actually supplied / stored.
 *   - No recovery percentage, no "recoverable $" figure, no forecast.
 *   - atRisk is the UNION of the 90+ bucket and denied rows — a denied
 *     claim that is also 90+ days old is counted ONCE, never twice.
 *   - actionable is the non-denied amount in the 0–90 day buckets.
 *   - Bad rows (unparseable amount, no date and no age) are collected
 *     and reported — they never crash the run and never enter a total.
 *   - The report is STATELESS: nothing is stored. The upload is analysed
 *     in memory and discarded; the live report reads rows, writes none.
 *
 * Flexible headers: payer/insurance, claim/claim_id, amount/balance,
 * dos/date_of_service, age/age_days — plus quoted CSV fields and CRLF.
 */

const { query: dbQuery } = require('./db');
const { daysUntil, isoDate } = require('./util');

const BUCKETS = ['0-30', '31-60', '61-90', '90+'];
const MAX_ROWS = 5000;

/** Round to cents — every money figure in the report goes through this. */
function money(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function bucketFor(ageDays) {
  if (ageDays <= 30) return '0-30';
  if (ageDays <= 60) return '31-60';
  if (ageDays <= 90) return '61-90';
  return '90+';
}

/* ------------------------------------------------------------------ */
/* CSV parsing (small, robust: quoted fields, "" escapes, CRLF).       */
/* ------------------------------------------------------------------ */

/**
 * Parse CSV text into an array of objects keyed by the header row.
 * The first non-empty line is the header. Fully empty lines are skipped.
 * Throws an ApiError-style Error (status 400) when there is no header.
 */
function parseCsv(csvText) {
  const text = String(csvText || '');
  const rows = [];
  let field = '';
  let row = [];
  let inQuotes = false;
  let i = 0;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => {
    pushField();
    // Skip a fully empty line.
    if (!(row.length === 1 && row[0].trim() === '')) rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') { inQuotes = true; i += 1; continue; }
    if (ch === ',') { pushField(); i += 1; continue; }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      pushRow();
      i += 1;
      continue;
    }
    if (ch === '\n') { pushRow(); i += 1; continue; }
    field += ch;
    i += 1;
  }
  pushRow();
  if (rows.length === 0) {
    const err = new Error('The CSV is empty — send a header row plus at least one data row.');
    err.status = 400;
    throw err;
  }
  const headers = rows[0].map((h) => String(h).trim());
  if (headers.length === 0 || headers.every((h) => h === '')) {
    const err = new Error('The CSV has no header row — the first row must name the columns (e.g. payer, claim, amount, date_of_service).');
    err.status = 400;
    throw err;
  }
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = r[idx] !== undefined ? r[idx] : ''; });
    return obj;
  });
}

/* ------------------------------------------------------------------ */
/* Row normalisation (flexible headers, bad rows collected).           */
/* ------------------------------------------------------------------ */

/** Normalise a header name: lower-case, spaces/hyphens → underscores. */
function normKey(k) {
  return String(k).trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '');
}

const FIELD_ALIASES = {
  payer: ['payer', 'insurance', 'payer_name', 'insurance_company', 'insurance_carrier', 'payor', 'payername'],
  claim: ['claim', 'claim_id', 'claim_number', 'payer_claim_number', 'claim_no', 'claimid'],
  patient: ['patient', 'patient_initials', 'initials', 'patient_name', 'patient_id'],
  amount: ['amount', 'balance', 'balance_due', 'billed_amount', 'amount_due', 'outstanding', 'outstanding_balance', 'total_due', 'ar_amount', 'amount_owed'],
  date: ['dos', 'date_of_service', 'date', 'service_date', 'dos_date', 'dateofservice'],
  ageDays: ['age', 'age_days', 'aging', 'days_old', 'days_outstanding', 'days', 'age_in_days', 'agedays'],
  denied: ['denied', 'denial', 'is_denied', 'denial_flag', 'status', 'claim_status'],
  denialCode: ['denial_code', 'denialcode', 'code'],
  reason: ['reason', 'denial_reason', 'denialreason'],
};

function pick(normalised, aliases) {
  for (const a of aliases) {
    if (normalised[a] !== undefined && String(normalised[a]).trim() !== '') return normalised[a];
  }
  return undefined;
}

/** Parse "$1,234.56" / "(1,234.56)" / "1200.50" → number, or null. */
function parseAmount(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim();
  if (s === '') return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  s = s.replace(/[$,\s]/g, '');
  if (s.startsWith('-')) { negative = true; s = s.slice(1); }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

/** Parse YYYY-MM-DD or MM/DD/YYYY → 'YYYY-MM-DD', or null. */
function parseDate(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s))) return s;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    const iso = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    if (!Number.isNaN(Date.parse(iso))) return iso;
  }
  return null;
}

function parseDenied(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1;
  const s = String(v).trim().toLowerCase();
  return ['yes', 'true', '1', 'y', 'denied', 'denial'].includes(s) || s.includes('denied');
}

/**
 * Normalise one raw row. Returns { item } for a good row or
 * { bad: reason } for a row that cannot be used. Never throws.
 */
function normalizeRow(raw, rowNumber) {
  const normalised = {};
  for (const [k, v] of Object.entries(raw || {})) normalised[normKey(k)] = v;

  const amount = parseAmount(pick(normalised, FIELD_ALIASES.amount));
  if (amount === null) {
    return { bad: `Row ${rowNumber}: amount is missing or not a number — the row was left out of every total.` };
  }
  if (amount <= 0) {
    return { bad: `Row ${rowNumber}: amount is $0 or negative — nothing outstanding on this row, so it was left out.` };
  }

  let ageDays = null;
  const ageRaw = pick(normalised, FIELD_ALIASES.ageDays);
  if (ageRaw !== undefined && String(ageRaw).trim() !== '') {
    const n = Number.parseInt(String(ageRaw).trim(), 10);
    if (Number.isFinite(n) && n >= 0) ageDays = n;
  }
  let date = null;
  const dateRaw = pick(normalised, FIELD_ALIASES.date);
  if (dateRaw !== undefined && String(dateRaw).trim() !== '') date = parseDate(dateRaw);
  if (ageDays === null && date !== null) ageDays = -daysUntil(date);
  if (ageDays === null) {
    return { bad: `Row ${rowNumber}: no usable age — give an age in days, or a date of service, so the row can be aged.` };
  }
  if (ageDays < 0) ageDays = 0; // a future date of service counts as 0 days old.

  const payer = pick(normalised, FIELD_ALIASES.payer);
  const claim = pick(normalised, FIELD_ALIASES.claim);
  const patient = pick(normalised, FIELD_ALIASES.patient);
  const denied = parseDenied(pick(normalised, FIELD_ALIASES.denied));
  const denialCode = pick(normalised, FIELD_ALIASES.denialCode);
  const reason = pick(normalised, FIELD_ALIASES.reason);

  return {
    item: {
      payer: payer !== undefined ? String(payer).trim() : 'Unknown payer',
      claim: claim !== undefined ? String(claim).trim() : null,
      patient: patient !== undefined ? String(patient).trim() : null,
      amount: money(amount),
      ageDays,
      date,
      denied,
      denialCode: denialCode !== undefined ? String(denialCode).trim() : null,
      reason: reason !== undefined ? String(reason).trim() : null,
    },
  };
}

/**
 * Normalise a batch of raw rows. Returns { items, badRows } where
 * badRows is { count, sample } (sample capped at 5, with the raw row).
 */
function normalizeAgingRows(rawRows) {
  const items = [];
  const bad = [];
  const rows = Array.isArray(rawRows) ? rawRows : [];
  rows.forEach((raw, idx) => {
    const rowNumber = idx + 2; // +1 for the header, +1 for 1-based rows.
    const out = normalizeRow(raw, rowNumber);
    if (out.item) items.push(out.item);
    else bad.push({ row: rowNumber, reason: out.bad, raw: raw && typeof raw === 'object' ? raw : { value: raw } });
  });
  return { items, badRows: { count: bad.length, sample: bad.slice(0, 5) } };
}

/* ------------------------------------------------------------------ */
/* The analyzer (pure — no DB).                                       */
/* ------------------------------------------------------------------ */

/** Build the report from already-normalised items. */
function analyzeItems(items, source) {
  const bucketTotals = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
  const bucketCounts = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
  const byPayer = new Map();
  let totalAr = 0;
  let deniedTotal = 0;
  let atRisk = 0;
  let actionable = 0;

  for (const it of items) {
    const b = bucketFor(it.ageDays);
    bucketTotals[b] = money(bucketTotals[b] + it.amount);
    bucketCounts[b] += 1;
    totalAr = money(totalAr + it.amount);
    const p = byPayer.get(it.payer) || { payer: it.payer, amount: 0, count: 0 };
    p.amount = money(p.amount + it.amount);
    p.count += 1;
    byPayer.set(it.payer, p);
    if (it.denied) deniedTotal = money(deniedTotal + it.amount);
    // atRisk = 90+ bucket OR denied — counted once even when both apply.
    if (b === '90+' || it.denied) atRisk = money(atRisk + it.amount);
    if (b !== '90+' && !it.denied) actionable = money(actionable + it.amount);
  }

  const topPayers = [...byPayer.values()]
    .sort((a, b) => b.amount - a.amount || b.count - a.count)
    .slice(0, 5);
  const oldestItems = [...items]
    .sort((a, b) => b.ageDays - a.ageDays || b.amount - a.amount)
    .slice(0, 5)
    .map((it) => ({ ...it }));
  const deniedItems = items.filter((it) => it.denied).map((it) => ({ ...it }));

  const nextActions = [];
  if (items.length === 0) {
    nextActions.push('No open AR in this report — nothing to follow up.');
  } else {
    oldestItems.forEach((it, i) => {
      nextActions.push(
        `${i + 1}. Follow up first — ${it.payer}, claim ${it.claim || '—'}: $${it.amount.toFixed(2)} outstanding, ${it.ageDays} days old.`
      );
    });
    if (bucketTotals['90+'] > 0) {
      nextActions.push(`Work the 90+ day bucket first — $${bucketTotals['90+'].toFixed(2)} across ${bucketCounts['90+']} claim(s) is the oldest money and the closest to being written off.`);
    }
    if (deniedItems.length > 0) {
      nextActions.push(`Appeal the ${deniedItems.length} denied claim(s) ($${deniedTotal.toFixed(2)}) — check each appeal deadline before it passes, oldest first.`);
    }
    if (actionable > 0) {
      nextActions.push(`The $${actionable.toFixed(2)} in the 0–90 day buckets is still inside normal payer timelines — follow up in age order, oldest first.`);
    }
  }

  return {
    source,
    generatedAt: new Date().toISOString(),
    rowsAnalyzed: items.length,
    totalAr: money(totalAr),
    bucketTotals,
    bucketCounts,
    topPayers,
    oldestItems,
    deniedItems,
    deniedCount: deniedItems.length,
    deniedTotal: money(deniedTotal),
    atRisk: money(atRisk),
    actionable: money(actionable),
    nextActions,
    note: 'Figures are computed from the rows supplied only — no recovery percentage or forecast is estimated. At-risk means 90+ days old or denied (counted once when both apply).',
  };
}

/**
 * Analyse raw rows (CSV-parsed objects or JSON rows) into a report.
 * `source` is 'upload' for a file/rows the caller supplied.
 */
function analyzeAging(rawRows, source = 'upload') {
  if (!Array.isArray(rawRows)) {
    const err = new Error('Send rows as a JSON array, or csvText with your aging report.');
    err.status = 400;
    throw err;
  }
  if (rawRows.length === 0) {
    const err = new Error('Send at least one row.');
    err.status = 400;
    throw err;
  }
  if (rawRows.length > MAX_ROWS) {
    const err = new Error(`Send at most ${MAX_ROWS} rows at a time.`);
    err.status = 400;
    throw err;
  }
  const { items, badRows } = normalizeAgingRows(rawRows);
  const report = analyzeItems(items, source);
  report.rowsReceived = rawRows.length;
  report.badRows = badRows;
  return report;
}

/* ------------------------------------------------------------------ */
/* Live data: the clinic's own claims + denials + ERA lines.           */
/* ------------------------------------------------------------------ */

/**
 * Build the same report from the clinic's stored rows.
 * q is a query function (sql, params) => Promise<{ rows }> — the shared
 * db query in the route, a pg-mem pool in tests. Reads only; writes
 * nothing. Open AR = claims with status submitted / partial / denied
 * (the shared OPEN_AR definition); balance = billed − paid; age = days
 * since date of service; denied = claim status 'denied' or an open
 * denial on the claim. ERA lines only add one honest note: payments
 * received but not yet matched to a claim.
 */
async function analyzeLiveData(q, clinicId) {
  const run = q || dbQuery;
  const { rows: claimRows } = await run(
    `SELECT c.id AS claim_id, c.date_of_service, c.billed_amount, c.paid_amount, c.status,
            p.initials AS patient_initials, p.payer
       FROM claims c JOIN patients p ON p.id = c.patient_id
      WHERE c.clinic_id = $1 AND c.status IN ('submitted', 'partial', 'denied')
      ORDER BY c.date_of_service ASC`,
    [clinicId]
  );
  const { rows: denialRows } = await run(
    `SELECT claim_id, denial_code, reason FROM denials
      WHERE clinic_id = $1 AND status = 'open'`,
    [clinicId]
  );
  const denialByClaim = new Map();
  for (const d of denialRows) {
    if (!denialByClaim.has(d.claim_id)) denialByClaim.set(d.claim_id, d);
  }
  const { rows: eraRows } = await run(
    `SELECT count(*)::int AS n, COALESCE(SUM(paid_amount), 0) AS total
       FROM era_lines WHERE clinic_id = $1 AND status = 'unmatched'`,
    [clinicId]
  );
  const unmatchedEra = eraRows[0] || { n: 0, total: 0 };

  const items = [];
  for (const c of claimRows) {
    const amount = money(Number(c.billed_amount || 0) - Number(c.paid_amount || 0));
    if (amount <= 0) continue; // nothing outstanding — not AR.
    const denial = denialByClaim.get(c.claim_id);
    const dos = isoDate(c.date_of_service);
    items.push({
      payer: c.payer ? String(c.payer).trim() : 'Unknown payer',
      claim: String(c.claim_id),
      patient: c.patient_initials || null,
      amount,
      ageDays: Math.max(0, -daysUntil(dos)),
      date: dos,
      denied: c.status === 'denied' || !!denial,
      denialCode: denial ? denial.denial_code || null : null,
      reason: denial ? denial.reason || null : null,
    });
  }

  const report = analyzeItems(items, 'live');
  report.rowsReceived = claimRows.length;
  report.badRows = { count: 0, sample: [] };
  report.unmatchedEraLines = Number(unmatchedEra.n || 0);
  report.unmatchedEraTotal = money(unmatchedEra.total || 0);
  if (report.unmatchedEraLines > 0) {
    report.nextActions.push(
      `Match the ${report.unmatchedEraLines} unmatched ERA payment(s) ($${report.unmatchedEraTotal.toFixed(2)}) to their claims — money already received but not yet posted can make the AR above look larger than it is.`
    );
  }
  return report;
}

module.exports = {
  parseCsv,
  normalizeRow,
  normalizeAgingRows,
  analyzeAging,
  analyzeItems,
  analyzeLiveData,
  bucketFor,
  MAX_ROWS,
};
