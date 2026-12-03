'use strict';

/**
 * Zenvy Agent — the in-app AI agent for the clinic owner (Pass 11).
 *
 * The agent is an ORCHESTRATOR over the platform's existing
 * capabilities. It never reimplements billing logic and never bypasses
 * an existing guard:
 *
 *   - appeal drafts ......... src/appeals.js createAppealDraftForDenial
 *                             (the SAME code path as POST /denials/:id/appeal-draft)
 *   - batch eligibility ..... src/routes/batch-eligibility.js
 *                             createBatchVerifications (same code path as
 *                             POST /verifications/batch — pending rows only,
 *                             never a live payer check)
 *   - claim scrubbing ........ src/scrub.js runScrub (same rules as
 *                             POST /claims/:id/scrub; the scrub gate that
 *                             blocks submission until scrub passes lives in
 *                             the submit route and is never touched here)
 *   - weekly report ......... src/routes/clinics.js getWeeklyReport
 *                             (same numbers as GET /reports/weekly)
 *   - daily digest .......... src/digest.js composeDigest (compose only —
 *                             the agent NEVER sends email; sending stays
 *                             with POST /alerts/send-digest, owner only)
 *   - AR / denials / auths ... the same queries and the same Open AR
 *                             definition (util.OPEN_AR_SQL) as the
 *                             dashboard and AR aging screens.
 *
 * GUARDRAILS (non-negotiable):
 *   - NO autonomous submissions to payers or clearinghouses.
 *   - NO payments. NO deletes.
 *   - Anything irreversible needs the owner's explicit approval first.
 *     Where an action cannot be done safely, the agent PREPARES it and
 *     ASKS — it never silently does something risky. Every action
 *     returns `needsOwnerApproval` + an `approvalNote` naming what the
 *     owner must still do, and every action is audited.
 *   - Appeal drafts stay 'draft' until the owner reviews them, marks
 *     them ready and files them in Appeals. The agent never files.
 *   - Scrubbing never changes a billed fact (CPT, amount, dates,
 *     authorization). The only automatic change is the one the
 *     existing scrub endpoint already makes: a draft claim that
 *     PASSES the scrub becomes 'ready'. Everything that fails is
 *     listed for the owner to fix.
 *
 * BRAIN: a real LLM integration point, upgradable. Gemini via REST
 * (generativelanguage.googleapis.com), key read ONLY from the
 * GEMINI_API_KEY environment variable — never hard-coded, never in a
 * file, never in a test. No paid API call is ever made from tests
 * (global fetch is stubbed there). When the key is missing or the
 * call fails, the agent still works in DATA-GROUNDED mode and says so
 * honestly: the answer is built only from the clinic's real numbers,
 * and missing data is answered with a plain "I don't have that".
 *
 * LANGUAGE: plain English + Urdu. A message written in Arabic script
 * is answered in Urdu; anything else in English. Data-grounded mode
 * uses bilingual templates.
 *
 * PRIVACY: patients are initials only, exactly like the rest of the
 * platform. The agent never invents numbers and never quotes another
 * clinic's data — every number comes from the requesting clinic's
 * rows, gathered by gatherClinicFacts() below.
 */

const { query } = require('./db');
const { toMoney, isoDate, daysUntil, OPEN_AR_SQL } = require('./util');
const { runScrub } = require('./scrub');
const { createAppealDraftForDenial } = require('./appeals');
const { createBatchVerifications } = require('./routes/batch-eligibility');
const { getWeeklyReport } = require('./routes/clinics');
const { composeDigest, renderDigestEmail } = require('./digest');

const GEMINI_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
// Per-model budget (ms). The old code shared ONE 20s timeout across all
// three models, so a single hanging model starved the whole fallback
// chain; each model now gets its own short budget instead.
const GEMINI_TIMEOUT_MS = 6000;
// Models called via the Interactions API (POST /v1beta/interactions) —
// Google's recommended API (GA since June 2026); both are listed as
// supported ModelOptions there, and gemini-4-hydrogen is "Free of charge"
// on the Free tier per the official pricing page. gemini-3.5-flash-lite
// stays on classic :generateContent, where it already answers.
const GEMINI_INTERACTIONS_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.8-flash']);
const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

function geminiUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

// Per-model timeout, read at call time so tests can shorten it via
// GEMINI_TIMEOUT_MS (default 6000ms).
function geminiTimeoutMs() {
  const v = Number(process.env.GEMINI_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : GEMINI_TIMEOUT_MS;
}

// One log line per Gemini attempt: model, outcome, latency. Never logs
// the key, the URL, or any request/response body.
function geminiLog(model, outcome, ms) {
  console.log(`[gemini] ${model} ${outcome} in ${ms}ms`);
}

/** Arabic-script characters (Urdu) — a message containing them is Urdu. */
const URDU_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

function isUrdu(text) {
  return typeof text === 'string' && URDU_RE.test(text);
}

function detectLang(text) {
  return isUrdu(text) ? 'ur' : 'en';
}

function money(n) {
  return `$${toMoney(n).toFixed(2)}`;
}

/* ------------------------------------------------------------------ */
/* Facts — the clinic's real numbers, nothing else.                    */
/* ------------------------------------------------------------------ */

/**
 * Gather every number the agent may quote, from this clinic's rows
 * only. All queries are clinic-scoped (clinic_id = $1) and reuse the
 * platform's own definitions (OPEN_AR_SQL for open AR, same as the
 * dashboard and AR aging screens).
 */
async function gatherClinicFacts(clinicId) {
  const q = async (sql, params) => (await query(sql, params)).rows;
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  const [recovered] = await q(
    `SELECT COALESCE(SUM(paid_amount), 0) AS total, count(*)::int AS n
       FROM claims WHERE clinic_id = $1 AND status IN ('paid', 'partial')
       AND updated_at >= $2`,
    [clinicId, monthStart]
  );
  const [openAr] = await q(
    `SELECT COALESCE(SUM(billed_amount - paid_amount), 0) AS total, count(*)::int AS n
       FROM claims WHERE clinic_id = $1 AND ${OPEN_AR_SQL}`,
    [clinicId]
  );
  const [draft] = await q(
    `SELECT COALESCE(SUM(billed_amount - paid_amount), 0) AS total, count(*)::int AS n
       FROM claims WHERE clinic_id = $1 AND status IN ('draft', 'ready')`,
    [clinicId]
  );
  const unpaidRows = await q(
    `SELECT c.*, p.initials AS patient_initials, p.payer AS patient_payer
       FROM claims c JOIN patients p ON p.id = c.patient_id
      WHERE c.clinic_id = $1 AND c.${OPEN_AR_SQL}
      ORDER BY c.date_of_service ASC`,
    [clinicId]
  );
  const denialRows = await q(
    `SELECT d.*, c.date_of_service, c.cpt_code, c.billed_amount, c.paid_amount,
            p.initials AS patient_initials, p.payer AS patient_payer,
            a.auth_number
       FROM denials d
       JOIN claims c ON c.id = d.claim_id
       JOIN patients p ON p.id = d.patient_id
       LEFT JOIN authorizations a ON a.id = c.authorization_id
      WHERE d.clinic_id = $1 AND d.status = 'open'
      ORDER BY d.appeal_deadline ASC, d.created_at DESC`,
    [clinicId]
  );
  const authRows = await q(
    `SELECT a.*, p.initials AS patient_initials
       FROM authorizations a JOIN patients p ON p.id = a.patient_id
      WHERE a.clinic_id = $1 AND a.status IN ('active', 'expiring')
      ORDER BY a.end_date ASC`,
    [clinicId]
  );
  const [weekDenials] = await q(
    `SELECT count(*)::int AS n FROM denials WHERE clinic_id = $1 AND created_at >= $2`,
    [clinicId, weekAgo]
  );
  const [counts] = await q(
    `SELECT
       (SELECT count(*)::int FROM claims WHERE clinic_id = $1) AS claims,
       (SELECT count(*)::int FROM patients WHERE clinic_id = $1 AND status = 'active') AS patients,
       (SELECT count(*)::int FROM authorizations WHERE clinic_id = $1) AS auths,
       (SELECT count(*)::int FROM claims WHERE clinic_id = $1 AND status = 'paid') AS paid_claims`,
    [clinicId]
  );

  const unpaid = unpaidRows.map((r) => {
    const balance = toMoney(r.billed_amount) - toMoney(r.paid_amount);
    const ageDays = Math.floor((today.getTime() - new Date(isoDate(r.date_of_service)).getTime()) / 86400000);
    return {
      claimId: r.id,
      patientInitials: r.patient_initials,
      payer: r.patient_payer || null,
      cptCode: r.cpt_code,
      dateOfService: isoDate(r.date_of_service),
      billed: toMoney(r.billed_amount),
      paid: toMoney(r.paid_amount),
      balance: Math.round(balance * 100) / 100,
      status: r.status,
      ageDays,
      bucket: ageDays <= 30 ? '0-30' : ageDays <= 60 ? '31-60' : ageDays <= 90 ? '61-90' : '90+',
    };
  });
  const arBuckets = { '0-30': { count: 0, balance: 0 }, '31-60': { count: 0, balance: 0 }, '61-90': { count: 0, balance: 0 }, '90+': { count: 0, balance: 0 } };
  for (const u of unpaid) {
    arBuckets[u.bucket].count += 1;
    arBuckets[u.bucket].balance = Math.round((arBuckets[u.bucket].balance + u.balance) * 100) / 100;
  }

  const denials = denialRows.map((r) => ({
    denialId: r.id,
    claimId: r.claim_id,
    patientInitials: r.patient_initials,
    payer: r.patient_payer || null,
    denialCode: r.denial_code,
    reason: r.reason,
    status: r.status,
    appealDeadline: isoDate(r.appeal_deadline),
    daysToDeadline: r.appeal_deadline ? daysUntil(r.appeal_deadline) : null,
    dateOfService: isoDate(r.date_of_service),
    cptCode: r.cpt_code,
    billed: toMoney(r.billed_amount),
    balance: Math.round((toMoney(r.billed_amount) - toMoney(r.paid_amount)) * 100) / 100,
    authNumber: r.auth_number || null,
  }));

  const auths = authRows.map((r) => ({
    authId: r.id,
    authNumber: r.auth_number,
    patientInitials: r.patient_initials,
    payer: r.payer || null,
    cptCodes: r.cpt_codes || null,
    totalUnits: r.total_units || 0,
    unitsUsed: r.units_used || 0,
    unitsRemaining: (r.total_units || 0) - (r.units_used || 0),
    startDate: isoDate(r.start_date),
    endDate: isoDate(r.end_date),
    daysLeft: r.end_date ? daysUntil(r.end_date) : null,
    status: r.status,
  }));
  const expiring = auths.filter((a) => a.daysLeft !== null && a.daysLeft <= 30);
  const expiring7 = expiring.filter((a) => a.daysLeft <= 7);
  const expiring14 = expiring.filter((a) => a.daysLeft <= 14);

  return {
    clinicId,
    recoveredThisMonth: toMoney(recovered.total),
    paidClaimsThisMonth: Number(recovered.n),
    openAr: toMoney(openAr.total),
    openArClaims: Number(openAr.n),
    draftBalance: toMoney(draft.total),
    draftClaims: Number(draft.n),
    unpaid,
    arBuckets,
    ar60Plus: toMoney(arBuckets['61-90'].balance + arBuckets['90+'].balance),
    ar60PlusCount: arBuckets['61-90'].count + arBuckets['90+'].count,
    ar90Plus: toMoney(arBuckets['90+'].balance),
    ar90PlusCount: arBuckets['90+'].count,
    denials,
    openDenials: denials.length,
    denialsThisWeek: Number(weekDenials.n),
    deniedBalance: Math.round(denials.reduce((s, d) => s + d.balance, 0) * 100) / 100,
    auths,
    expiringAuths: expiring,
    expiring7,
    expiring14,
    totalClaims: Number(counts.claims),
    activePatients: Number(counts.patients),
    totalAuths: Number(counts.auths),
    paidClaims: Number(counts.paid_claims),
    hasData: Number(counts.claims) > 0 || Number(counts.patients) > 0 || Number(counts.auths) > 0,
  };
}

/* ------------------------------------------------------------------ */
/* Watch — proactive attention items, oldest / most urgent first.      */
/* ------------------------------------------------------------------ */

function buildWatch(facts) {
  const items = [];
  for (const d of facts.denials) {
    items.push({
      type: 'denial',
      severity: d.daysToDeadline !== null && d.daysToDeadline <= 7 ? 'urgent' : 'high',
      title: `Denial ${d.denialCode || ''} on claim #${d.claimId} (${d.patientInitials})`,
      detail: d.reason || 'No reason recorded.',
      amount: d.balance,
      claimId: d.claimId,
      denialId: d.denialId,
      deadline: d.appealDeadline,
      daysLeft: d.daysToDeadline,
      action: 'appeal-letter',
    });
  }
  for (const u of facts.unpaid.filter((x) => x.bucket === '90+')) {
    items.push({
      type: 'ar-90',
      severity: 'urgent',
      title: `Unpaid over 90 days — claim #${u.claimId} (${u.patientInitials})`,
      detail: `Billed ${money(u.billed)} on ${u.dateOfService}, ${u.ageDays} days old, ${money(u.balance)} still owed.`,
      amount: u.balance,
      claimId: u.claimId,
      ageDays: u.ageDays,
      action: 'ar-follow-up',
    });
  }
  for (const u of facts.unpaid.filter((x) => x.bucket === '61-90')) {
    items.push({
      type: 'ar-60',
      severity: 'high',
      title: `Unpaid 61–90 days — claim #${u.claimId} (${u.patientInitials})`,
      detail: `Billed ${money(u.billed)} on ${u.dateOfService}, ${u.ageDays} days old, ${money(u.balance)} still owed.`,
      amount: u.balance,
      claimId: u.claimId,
      ageDays: u.ageDays,
      action: 'ar-follow-up',
    });
  }
  for (const a of facts.expiring7) {
    items.push({
      type: 'auth-expiring',
      severity: 'urgent',
      title: `Authorization ${a.authNumber} (${a.patientInitials}) ends in ${a.daysLeft} day(s)`,
      detail: `${a.unitsRemaining} unit(s) left, ends ${a.endDate}.`,
      authId: a.authId,
      daysLeft: a.daysLeft,
      action: 'auth-renewals',
    });
  }
  for (const a of facts.expiringAuths.filter((x) => x.daysLeft > 7 && x.daysLeft <= 14)) {
    items.push({
      type: 'auth-expiring',
      severity: 'high',
      title: `Authorization ${a.authNumber} (${a.patientInitials}) ends in ${a.daysLeft} day(s)`,
      detail: `${a.unitsRemaining} unit(s) left, ends ${a.endDate}.`,
      authId: a.authId,
      daysLeft: a.daysLeft,
      action: 'auth-renewals',
    });
  }
  for (const a of facts.expiringAuths.filter((x) => x.daysLeft > 14)) {
    items.push({
      type: 'auth-expiring',
      severity: 'medium',
      title: `Authorization ${a.authNumber} (${a.patientInitials}) ends in ${a.daysLeft} day(s)`,
      detail: `${a.unitsRemaining} unit(s) left, ends ${a.endDate}.`,
      authId: a.authId,
      daysLeft: a.daysLeft,
      action: 'auth-renewals',
    });
  }
  const order = { urgent: 0, high: 1, medium: 2 };
  items.sort((a, b) => order[a.severity] - order[b.severity]);
  return items;
}

/* ------------------------------------------------------------------ */
/* Daily brief — plain language, top 3 actions, money at stake.        */
/* ------------------------------------------------------------------ */

function buildBrief(facts, lang) {
  const ur = lang === 'ur';
  if (!facts.hasData) {
    return {
      headline: ur
        ? 'آپ کے کلینک میں ابھی کوئی ڈیٹا نہیں ہے — پہلا مریض شامل کریں، پھر میں یہاں روزانہ بریف دوں گا۔'
        : 'Your clinic has no data yet — add your first patient and I will give you a daily brief here.',
      actions: [],
      moneyAtStake: 0,
    };
  }
  const parts = [];
  if (facts.openDenials > 0) {
    parts.push(ur
      ? `${facts.openDenials} کھلی ڈینائل ہیں، ${money(facts.deniedBalance)} کی رقم پھنسی ہوئی ہے۔`
      : `${facts.openDenials} open denial${facts.openDenials === 1 ? '' : 's'} holding ${money(facts.deniedBalance)}.`);
  }
  if (facts.ar60PlusCount > 0) {
    parts.push(ur
      ? `60 دن سے زیادہ پرانی AR میں ${money(facts.ar60Plus)} ہے (${facts.ar60PlusCount} کلیم)۔`
      : `${money(facts.ar60Plus)} in AR over 60 days old (${facts.ar60PlusCount} claim${facts.ar60PlusCount === 1 ? '' : 's'}).`);
  }
  if (facts.expiringAuths.length > 0) {
    parts.push(ur
      ? `${facts.expiringAuths.length} اتھارائزیشن 30 دن میں ختم ہو رہی ہیں۔`
      : `${facts.expiringAuths.length} authorization${facts.expiringAuths.length === 1 ? '' : 's'} ending within 30 days.`);
  }
  if (facts.recoveredThisMonth > 0) {
    parts.push(ur
      ? `اس مہینے اب تک ${money(facts.recoveredThisMonth)} وصول ہوا ہے۔`
      : `${money(facts.recoveredThisMonth)} recovered so far this month.`);
  }
  if (parts.length === 0) {
    parts.push(ur
      ? 'سب کچھ ٹھیک لگ رہا ہے — کوئی کھلی ڈینائل نہیں، کوئی پرانی AR نہیں، کوئی اتھارائزیشن ختم نہیں ہو رہی۔'
      : 'Everything looks clear — no open denials, no old AR, no authorizations expiring soon.');
  }
  const actions = [];
  if (facts.denials.length > 0) {
    const d = facts.denials[0];
    actions.push({
      rank: 1,
      action: 'appeal-letter',
      denialId: d.denialId,
      text: ur
        ? `ڈینائل ${d.denialCode || ''} (کلیم #${d.claimId}) کے لیے اپیل لیٹر تیار کریں${d.daysToDeadline !== null ? ` — ڈیڈ لائن ${d.daysToDeadline} دن میں ہے` : ''}۔`
        : `Draft the appeal for denial ${d.denialCode || ''} on claim #${d.claimId}${d.daysToDeadline !== null ? ` — deadline in ${d.daysToDeadline} day${d.daysToDeadline === 1 ? '' : 's'}` : ''}.`,
    });
  }
  const oldest = facts.unpaid[0];
  if (oldest) {
    actions.push({
      rank: actions.length + 1,
      action: 'ar-follow-up',
      claimId: oldest.claimId,
      text: ur
        ? `سب سے پرانی AR پر فالو اپ کریں — کلیم #${oldest.claimId}، ${money(oldest.balance)}، ${oldest.ageDays} دن پرانا۔`
        : `Follow up the oldest AR first — claim #${oldest.claimId}, ${money(oldest.balance)}, ${oldest.ageDays} days old.`,
    });
  }
  const auth = facts.expiringAuths[0];
  if (auth) {
    actions.push({
      rank: actions.length + 1,
      action: 'auth-renewals',
      authId: auth.authId,
      text: ur
        ? `اتھارائزیشن ${auth.authNumber} کی تجدید کی تیاری کریں — ${auth.daysLeft} دن باقی، ${auth.unitsRemaining} یونٹ باقی۔`
        : `Prepare the renewal for authorization ${auth.authNumber} — ${auth.daysLeft} day${auth.daysLeft === 1 ? '' : 's'} left, ${auth.unitsRemaining} unit${auth.unitsRemaining === 1 ? '' : 's'} remaining.`,
    });
  }
  return {
    headline: parts.join(' '),
    actions: actions.slice(0, 3),
    moneyAtStake: facts.openAr, // open AR already includes denied claims — never double-count
    counts: {
      openDenials: facts.openDenials,
      openAr: facts.openAr,
      openArClaims: facts.openArClaims,
      recoveredThisMonth: facts.recoveredThisMonth,
      expiringAuths: facts.expiringAuths.length,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Data-grounded Q&A — answers ONLY from facts, never invented.        */
/* ------------------------------------------------------------------ */

const NO_DATA_EN = 'I don’t have that in your clinic’s data yet — add the records and I can answer from real numbers.';
const NO_DATA_UR = 'یہ معلومات آپ کے کلینک کے ڈیٹا میں ابھی نہیں ہیں — ریکارڈ شامل کریں، پھر میں اصل اعداد سے جواب دوں گا۔';

function groundedAnswer(message, facts, lang) {
  const ur = lang === 'ur';
  const noData = ur ? NO_DATA_UR : NO_DATA_EN;
  const m = (message || '').toLowerCase();

  // Short tokens ('ar') must match whole words — otherwise 'revenue'
  // or 'year' would false-positive. Longer words match as substrings
  // ('denials' should still catch 'denial').
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wants = (...words) => words.some((w) => (w.length <= 3
    ? new RegExp(`\\b${escRe(w)}\\b`).test(m)
    : m.includes(w)));
  const wantsUrdu = (...words) => words.some((w) => (message || '').includes(w));

  // Denials
  if (wants('denial', 'denied', 'deny') || wantsUrdu('ڈینائل', 'مسترد')) {
    if (facts.openDenials === 0) {
      return ur
        ? 'آپ کے کلینک میں کوئی کھلی ڈینائل نہیں ہے۔'
        : 'You have no open denials in this clinic.';
    }
    const lines = facts.denials.slice(0, 5).map((d) =>
      ur
        ? `کلیم #${d.claimId} (${d.patientInitials}) — ${d.denialCode || 'کوڈ نہیں'}، ${money(d.balance)}${d.appealDeadline ? `، ڈیڈ لائن ${d.appealDeadline}` : ''}`
        : `Claim #${d.claimId} (${d.patientInitials}) — ${d.denialCode || 'no code'}, ${money(d.balance)}${d.appealDeadline ? `, appeal deadline ${d.appealDeadline}` : ''}`);
    return ur
      ? `آپ کے ${facts.openDenials} کھلی ڈینائل ہیں، کل ${money(facts.deniedBalance)}:\n${lines.join('\n')}`
      : `You have ${facts.openDenials} open denial${facts.openDenials === 1 ? '' : 's'}, ${money(facts.deniedBalance)} in total:\n${lines.join('\n')}`;
  }

  // AR / money owed
  if (wants('ar', 'aging', 'owed', 'outstanding', 'unpaid', 'follow up', 'follow-up', 'receivable') || wantsUrdu('بقایا', 'واجب', 'رقم')) {
    if (facts.openArClaims === 0) {
      return ur ? 'آپ کی کوئی کھلی AR نہیں ہے — سب کچھ وصول ہو چکا ہے۔' : 'You have no open AR — nothing is outstanding.';
    }
    return ur
      ? `کھلی AR: ${money(facts.openAr)} (${facts.openArClaims} کلیم)۔ 61–90 دن: ${money(facts.arBuckets['61-90'].balance)}، 90 دن سے زیادہ: ${money(facts.ar90Plus)} (${facts.ar90PlusCount} کلیم)۔ سب سے پرانا کلیم #${facts.unpaid[0].claimId} ہے — ${money(facts.unpaid[0].balance)}، ${facts.unpaid[0].ageDays} دن پرانا۔`
      : `Open AR is ${money(facts.openAr)} across ${facts.openArClaims} claim${facts.openArClaims === 1 ? '' : 's'}. 61–90 days: ${money(facts.arBuckets['61-90'].balance)}; over 90 days: ${money(facts.ar90Plus)} (${facts.ar90PlusCount} claim${facts.ar90PlusCount === 1 ? '' : 's'}). The oldest is claim #${facts.unpaid[0].claimId} — ${money(facts.unpaid[0].balance)}, ${facts.unpaid[0].ageDays} days old.`;
  }

  // Authorizations
  if (wants('auth', 'authorization') || wantsUrdu('اتھارائزیشن')) {
    if (facts.expiringAuths.length === 0) {
      return ur
        ? `آپ کی ${facts.totalAuths} اتھارائزیشن ہیں اور 30 دن میں کوئی ختم نہیں ہو رہی۔`
        : `You have ${facts.totalAuths} authorization${facts.totalAuths === 1 ? '' : 's'} and none expire within 30 days.`;
    }
    const lines = facts.expiringAuths.slice(0, 5).map((a) =>
      ur
        ? `${a.authNumber} (${a.patientInitials}) — ${a.daysLeft} دن باقی، ${a.unitsRemaining} یونٹ باقی، ختم ${a.endDate}`
        : `${a.authNumber} (${a.patientInitials}) — ${a.daysLeft} day${a.daysLeft === 1 ? '' : 's'} left, ${a.unitsRemaining} unit${a.unitsRemaining === 1 ? '' : 's'} remaining, ends ${a.endDate}`);
    return ur
      ? `${facts.expiringAuths.length} اتھارائزیشن 30 دن میں ختم ہو رہی ہیں:\n${lines.join('\n')}`
      : `${facts.expiringAuths.length} authorization${facts.expiringAuths.length === 1 ? '' : 's'} expire within 30 days:\n${lines.join('\n')}`;
  }

  // Recovered / paid
  if (wants('recover', 'paid', 'payment', 'collect', 'earn') || wantsUrdu('وصول', 'ادائیگی')) {
    return ur
      ? `اس مہینے اب تک ${money(facts.recoveredThisMonth)} وصول ہوا ہے (${facts.paidClaimsThisMonth} کلیم)۔ کل وصول شدہ کلیم: ${facts.paidClaims}۔`
      : `${money(facts.recoveredThisMonth)} recovered so far this month (${facts.paidClaimsThisMonth} claim${facts.paidClaimsThisMonth === 1 ? '' : 's'}). ${facts.paidClaims} paid claim${facts.paidClaims === 1 ? '' : 's'} in total.`;
  }

  // Claims overview / how many
  if (wants('claim', 'how many', 'overview', 'summary', 'status') || wantsUrdu('کلیم', 'خلاصہ')) {
    return ur
      ? `کل کلیم: ${facts.totalClaims} — کھلی AR: ${money(facts.openAr)} (${facts.openArClaims} کلیم)، ڈرافٹ: ${money(facts.draftBalance)} (${facts.draftClaims} کلیم)، کھلی ڈینائل: ${facts.openDenials}۔`
      : `Total claims: ${facts.totalClaims} — open AR ${money(facts.openAr)} (${facts.openArClaims} claim${facts.openArClaims === 1 ? '' : 's'}), drafts ${money(facts.draftBalance)} (${facts.draftClaims} claim${facts.draftClaims === 1 ? '' : 's'}), open denials ${facts.openDenials}.`;
  }

  // Patients
  if (wants('patient') || wantsUrdu('مریض')) {
    return ur
      ? `آپ کے ${facts.activePatients} فعال مریض ہیں۔`
      : `You have ${facts.activePatients} active patient${facts.activePatients === 1 ? '' : 's'}.`;
  }

  // What can the agent do
  if (wants('what can you', 'help', 'do for me', 'abilities', 'actions') || wantsUrdu('کیا کر سکتے')) {
    return ur
      ? 'میں آپ کے کلینک کے اصل ڈیٹا سے جواب دیتا ہوں — ڈینائل، AR، اتھارائزیشن، وصولی۔ اور میں کام بھی کر سکتا ہوں: اپیل لیٹر تیار کرنا، بیچ ایلیجیبلٹی، AR فالو اپ، کلیم اسکرب، اتھارائزیشن تجدید کی فہرست، اور ہفتہ وار رپورٹ۔ کوئی بھی کام پیئر کو بھیجے یا پیسے ادا کیے بغیر تیار کیا جاتا ہے — آپ کی منظوری کے بغیر کچھ نہیں ہوتا۔'
      : 'I answer from your clinic’s real data — denials, AR, authorizations, recoveries. And I can act: draft appeal letters, run batch eligibility, draft AR follow-ups, scrub claims, prepare authorization renewal checklists, and build the weekly report. Everything is prepared, never sent to a payer or paid, without your approval first.';
  }

  // No matching intent, or no data at all — say so plainly.
  if (!facts.hasData) return noData;
  return ur
    ? 'میں اس سوال کا جواب آپ کے کلینک کے ڈیٹا سے نہیں دے سکتا — مجھ سے ڈینائل، AR، اتھارائزیشن یا وصولی کے بارے میں پوچھیں، یا نیچے دیے گئے ایکشن بٹن استعمال کریں۔ میں کبھی اندازے سے نمبر نہیں بتاتا۔'
    : 'I can’t answer that from your clinic’s data — ask me about denials, AR, authorizations or recoveries, or use one of the action buttons below. I never guess numbers.';
}

/* ------------------------------------------------------------------ */
/* Gemini — the upgradable LLM integration point.                      */
/* ------------------------------------------------------------------ */

function geminiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

/**
 * Ask Gemini, grounded in the clinic's facts. The prompt carries ONLY
 * the facts object (real numbers, initials only) plus the user's
 * message, and instructs the model to use only those facts, to say
 * "I don't have that" when the facts don't cover the question, and to
 * answer in the user's language. Returns the model's text, or null
 * when the key is missing or every call fails — the caller then falls
 * back to the data-grounded answer. No API call is ever made without
 * a key, and tests stub global fetch.
 *
 * Model fallback: Google retires model names — the 1.5/2.0/2.5-flash
 * names all return 404 ("model not found") for this key under v1beta
 * even with a valid key and the API enabled — so we try the models
 * that actually exist for the account, in order, and use the first one
 * that answers. (Verified via the AI Studio model picker: gemini-4-hydrogen
 * is tried first — the strongest free model, "Frontier-level intelligence"
 * (3 Dec 2026); gemini-3.8-flash is the strongest free Flash; gemini-3.5-flash-lite
 * is the last fallback. Gemini 4 Carbon is stronger still but Paid/billing-only,
 * so it is not tried.) Each model gets its own ~6s timeout, so a hanging
 * model cannot starve the fallback chain, and every attempt is logged.
 *
 * Route: gemini-4-hydrogen and gemini-3.8-flash go through the
 * Interactions API (POST /v1beta/interactions, API key in the
 * x-goog-api-key header, snake_case body, model in the body; the
 * answer is the text of the model_output steps) — the API Google
 * recommends, and the route those models are listed for. The last
 * fallback, gemini-3.5-flash-lite, keeps the classic :generateContent
 * call that already answers for it.
 */
async function callGenerateContent({ model, key, system, prompt, signal }) {
  const res = await fetch(`${geminiUrl(model)}?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 600 },
    }),
  });
  if (!res.ok) return { ok: false, status: res.status, text: null };
  const data = await res.json();
  const text = data && data.candidates && data.candidates[0]
    && data.candidates[0].content && data.candidates[0].content.parts
    && data.candidates[0].content.parts.map((p) => p.text || '').join('').trim();
  return { ok: true, status: res.status, text: text || null };
}

async function callInteractions({ model, key, system, prompt, signal }) {
  const res = await fetch(GEMINI_INTERACTIONS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    signal,
    body: JSON.stringify({
      model,
      input: prompt,
      system_instruction: system,
      generation_config: { max_output_tokens: 600, thinking_level: 'low' },
    }),
  });
  if (!res.ok) return { ok: false, status: res.status, text: null };
  const data = await res.json();
  const steps = (data && Array.isArray(data.steps)) ? data.steps : [];
  const text = steps
    .filter((s) => s && s.type === 'model_output' && Array.isArray(s.content))
    .flatMap((s) => s.content)
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
    .trim();
  return { ok: true, status: res.status, text: text || null };
}

async function geminiChat({ message, facts, lang }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const system = lang === 'ur'
    ? 'You are Zenvy Agent, a billing assistant for one ABA therapy clinic. Answer ONLY from the clinic facts below (real numbers, patient initials only). Never invent a number, a date, a payer or a patient. If the facts do not cover the question, say so plainly in Urdu. Answer in Urdu. Keep it short and plain.'
    : 'You are Zenvy Agent, a billing assistant for one ABA therapy clinic. Answer ONLY from the clinic facts below (real numbers, patient initials only). Never invent a number, a date, a payer or a patient. If the facts do not cover the question, say so plainly. Answer in English. Keep it short and plain.';
  const prompt = `Clinic facts (JSON):\n${JSON.stringify(facts)}\n\nOwner's question: ${message}`;
  for (const model of GEMINI_MODELS) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), geminiTimeoutMs());
    try {
      const call = GEMINI_INTERACTIONS_MODELS.has(model) ? callInteractions : callGenerateContent;
      const result = await call({ model, key, system, prompt, signal: controller.signal });
      const ms = Date.now() - started;
      if (!result.ok) {
        geminiLog(model, `http ${result.status}`, ms);
        continue;
      }
      if (result.text) {
        geminiLog(model, 'ok', ms);
        return { text: result.text, model };
      }
      geminiLog(model, 'empty', ms);
    } catch (err) {
      const ms = Date.now() - started;
      if (err && err.name === 'AbortError') geminiLog(model, 'timeout', ms);
      else geminiLog(model, `error ${err && err.name ? err.name : 'Error'}`, ms);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * One chat turn. Tries the LLM when a key is configured; otherwise —
 * or when the LLM call fails — answers from the clinic's real data
 * and says so honestly via `mode: 'grounded'`.
 */
async function chatWithAgent({ message, facts }) {
  const lang = detectLang(message);
  const ai = await geminiChat({ message, facts, lang });
  if (ai) {
    return { answer: ai.text, lang, mode: 'ai', aiConnected: true, model: ai.model };
  }
  return {
    answer: groundedAnswer(message, facts, lang),
    lang,
    mode: 'grounded',
    aiConnected: geminiConfigured(),
    model: null,
    note: geminiConfigured()
      ? 'AI chat is not connected right now — here is what your data shows.'
      : 'AI chat is not connected yet — here is what your data shows.',
  };
}

/* ------------------------------------------------------------------ */
/* Actions — the agent DOES tasks, inside the guardrails.              */
/* Every action returns { result, needsOwnerApproval, approvalNote }.  */
/* Nothing here submits to a payer, pays anything, or deletes data.    */
/* ------------------------------------------------------------------ */

const ACTION_NAMES = [
  'appeal-letter',
  'batch-eligibility',
  'ar-follow-up',
  'scrub-claims',
  'auth-renewals',
  'weekly-report',
];
/** Actions that write rows (viewers are refused — same rule as every write route). */
const WRITE_ACTIONS = new Set(['appeal-letter', 'batch-eligibility', 'scrub-claims']);

function followUpDraft(claim) {
  return {
    subject: `Follow-up — claim #${claim.claimId} (${claim.patientInitials}), ${money(claim.balance)} outstanding ${claim.ageDays} days`,
    script: `Hello, I'm calling from our clinic about claim #${claim.claimId} for patient ${claim.patientInitials} — date of service ${claim.dateOfService}, CPT ${claim.cptCode}, billed ${money(claim.billed)}. It has been ${claim.ageDays} days since the date of service and ${money(claim.balance)} is still outstanding. Could you please confirm the claim status and what is needed to release payment? Reference: our records show the claim status as ${claim.status}.`,
    email: `Subject: Payment status — claim #${claim.claimId} (${claim.dateOfService})\n\nHello,\n\nWe are following up on claim #${claim.claimId} for patient ${claim.patientInitials} (date of service ${claim.dateOfService}, CPT ${claim.cptCode}, billed ${money(claim.billed)}). ${money(claim.balance)} remains outstanding ${claim.ageDays} days after the date of service.\n\nCould you please confirm the claim status and let us know what is needed to release payment?\n\nThank you.`,
  };
}

function renewalChecklist(auth) {
  return [
    `Call ${auth.payer || 'the payer'} — confirm the renewal process for authorization ${auth.authNumber}.`,
    `Confirm remaining units: ${auth.unitsRemaining} of ${auth.totalUnits} left; ask whether unused units carry over.`,
    `Confirm the new authorization's start date (current one ends ${auth.endDate}, ${auth.daysLeft} day${auth.daysLeft === 1 ? '' : 's'} left).`,
    `Ask for the new authorization number and update the authorization in the platform — do not bill past ${auth.endDate} until it is on file.`,
    `Tell the scheduling team: patient ${auth.patientInitials} must not be booked past ${auth.endDate} without the renewed authorization.`,
  ];
}

async function runAction(action, params, clinic, actor) {
  const cid = clinic.id;
  switch (action) {
    case 'appeal-letter': {
      const denialId = Number(params.denialId);
      if (!Number.isInteger(denialId) || denialId <= 0) {
        throw Object.assign(new Error('Send denialId for the denial to appeal.'), { status: 400 });
      }
      // Same code path as POST /denials/:id/appeal-draft — the draft is
      // PREPARED only. It stays 'draft' until the owner reviews it in
      // Appeals, marks it ready and files it. The agent never files.
      const made = await createAppealDraftForDenial(query, clinic, denialId, actor);
      return {
        result: {
          draft: made.draft,
          template: made.template,
          templateLabel: made.templateLabel,
          denialId,
        },
        needsOwnerApproval: true,
        approvalNote: 'Draft prepared — review it in Appeals, mark it ready, then file it. Nothing was sent to the payer.',
      };
    }

    case 'batch-eligibility': {
      // Same code path as POST /verifications/batch — one PENDING
      // verification per patient, never a live payer check, never a
      // duplicate. The biller still calls / checks each payer and
      // records the payer's answer.
      const made = await createBatchVerifications(query, clinic, params.patientIds, actor);
      return {
        result: {
          created: made.created,
          skipped: made.skipped,
          summary: made.summary,
        },
        needsOwnerApproval: true,
        approvalNote: 'Pending verifications were created only — no patient was checked with a payer. Work through the list and record each payer’s answer.',
      };
    }

    case 'ar-follow-up': {
      const facts = await gatherClinicFacts(cid);
      const prioritized = facts.unpaid.slice(0, 5).map((u) => ({
        claimId: u.claimId,
        patientInitials: u.patientInitials,
        payer: u.payer,
        dateOfService: u.dateOfService,
        ageDays: u.ageDays,
        bucket: u.bucket,
        balance: u.balance,
      }));
      const oldest = facts.unpaid[0] || null;
      return {
        result: {
          prioritized,
          oldestFirst: oldest ? oldest.claimId : null,
          totalOpenAr: facts.openAr,
          draft: oldest ? followUpDraft(oldest) : null,
        },
        needsOwnerApproval: true,
        approvalNote: oldest
          ? 'Follow-up draft prepared for the oldest AR first — review it, then call or email the payer yourself. No payer was contacted.'
          : 'No open AR to follow up — nothing to do.',
      };
    }

    case 'scrub-claims': {
      // Same rules as POST /claims/:id/scrub (src/scrub.js runScrub).
      // Only draft / ready claims are scrubbed, or the clinic-scoped
      // claimIds the owner named. A billed fact (CPT, amount, dates,
      // authorization) is NEVER changed here. The only automatic
      // change is the one the scrub endpoint already makes: a draft
      // claim that PASSES becomes 'ready'. Everything that fails is
      // listed for the owner to fix.
      let claims;
      if (Array.isArray(params.claimIds) && params.claimIds.length > 0) {
        const ids = [...new Set(params.claimIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))];
        if (ids.length === 0) throw Object.assign(new Error('claimIds must contain at least one valid claim ID.'), { status: 400 });
        claims = [];
        for (const id of ids) {
          const { rows } = await query('SELECT * FROM claims WHERE id = $1 AND clinic_id = $2', [id, cid]);
          if (rows.length === 0) throw Object.assign(new Error(`Claim #${id} not found in this clinic.`), { status: 404 });
          claims.push(rows[0]);
        }
      } else {
        const { rows } = await query(
          "SELECT * FROM claims WHERE clinic_id = $1 AND status IN ('draft', 'ready') ORDER BY date_of_service ASC",
          [cid]
        );
        claims = rows;
      }
      const results = [];
      let passed = 0;
      let markedReady = 0;
      for (const claim of claims) {
        const result = await runScrub(query, cid, claim);
        const nextStatus = result.passed && claim.status === 'draft' ? 'ready' : claim.status;
        if (nextStatus !== claim.status) markedReady += 1;
        await query(
          `UPDATE claims SET scrub_status = $1, scrub_errors = $2, status = $3, updated_at = now()
            WHERE id = $4`,
          [result.passed ? 'passed' : 'failed', JSON.stringify(result.errors), nextStatus, claim.id]
        );
        if (result.passed) passed += 1;
        results.push({
          claimId: claim.id,
          patientInitials: undefined,
          passed: result.passed,
          errors: result.errors,
          status: nextStatus,
        });
      }
      // Patient initials for the report (read-only, same clinic).
      for (const r of results) {
        const { rows } = await query(
          'SELECT p.initials FROM claims c JOIN patients p ON p.id = c.patient_id WHERE c.id = $1',
          [r.claimId]
        );
        r.patientInitials = rows.length ? rows[0].initials : null;
      }
      return {
        result: {
          checked: results.length,
          passed,
          failed: results.length - passed,
          markedReady,
          autoFixed: markedReady,
          claims: results,
        },
        needsOwnerApproval: true,
        approvalNote: results.some((r) => !r.passed)
          ? 'Scrub finished — every error is listed above for you to fix. No billed fact was changed; only claims that passed were moved draft → ready.'
          : 'All scrubbed claims passed — the ones that were drafts are now ready to submit. Review before you submit anything.',
      };
    }

    case 'auth-renewals': {
      const facts = await gatherClinicFacts(cid);
      const checklists = facts.expiringAuths.map((a) => ({
        authId: a.authId,
        authNumber: a.authNumber,
        patientInitials: a.patientInitials,
        payer: a.payer,
        endDate: a.endDate,
        daysLeft: a.daysLeft,
        unitsRemaining: a.unitsRemaining,
        checklist: renewalChecklist(a),
      }));
      return {
        result: { expiring: facts.expiringAuths.length, checklists },
        needsOwnerApproval: true,
        approvalNote: checklists.length > 0
          ? 'Renewal checklists prepared — work through them and update each authorization in the platform when the payer confirms. No authorization was changed.'
          : 'No authorizations expire within 30 days — nothing to renew.',
      };
    }

    case 'weekly-report': {
      // Same numbers as GET /reports/weekly (src/routes/clinics.js
      // getWeeklyReport) + the digest items the platform already
      // composes (src/digest.js composeDigest). PREPARED only — the
      // agent never sends email. Sending stays with the owner's
      // Send-digest button (POST /alerts/send-digest).
      const report = await getWeeklyReport(query, cid);
      const items = await composeDigest(query, clinic);
      const rendered = renderDigestEmail(clinic, items, new Date().toISOString().slice(0, 10));
      return {
        result: {
          report,
          digestItems: items,
          digestSubject: rendered.subject,
          digestPreview: rendered.text,
        },
        needsOwnerApproval: true,
        approvalNote: 'Weekly report and digest prepared — review them, then send the digest from Alerts when you approve. No email was sent.',
      };
    }

    default: {
      throw Object.assign(new Error(`Unknown action "${action}". Available: ${ACTION_NAMES.join(', ')}.`), { status: 400 });
    }
  }
}

module.exports = {
  GEMINI_MODELS,
  isUrdu,
  detectLang,
  geminiConfigured,
  gatherClinicFacts,
  buildWatch,
  buildBrief,
  groundedAnswer,
  geminiChat,
  chatWithAgent,
  ACTION_NAMES,
  WRITE_ACTIONS,
  followUpDraft,
  renewalChecklist,
  runAction,
};
