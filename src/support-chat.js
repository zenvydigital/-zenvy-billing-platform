'use strict';

/**
 * AI Support Assistant — the read-only / zero-task chat backend (Pass 23).
 *
 * ZERO-TASK ARCHITECTURE (non-negotiable, enforced by test):
 * this module imports ONLY ./db (read queries + its own chat-log and
 * ticket tables) and ./support-knowledge (SELECT on ai_knowledge).
 * It never imports src/agent.js (the Pass 11/12 orchestrator),
 * src/appeals.js, src/scrub.js, src/wallet.js, src/stedi.js,
 * src/test-pass.js, or any other module that can change billing
 * data. It calls the LLM (Gemini) and reads the knowledge base —
 * nothing else. The clinic route injects the clinic-data grounded
 * answer as a plain function argument, so this module never even
 * sees the orchestrator.
 *
 * What a turn does, in order:
 *   1. PHI guard — a message carrying an obvious SSN pattern (or
 *      naming a Social Security number) is refused with a short
 *      message. Nothing is sent to the LLM and the raw text is
 *      NEVER stored: the log keeps '[message removed — possible
 *      personal information]'.
 *   2. Knowledge-base answer — answerFromKnowledge() retrieves the
 *      best active ai_knowledge entries and, when Gemini is
 *      configured, asks it to answer USING ONLY those entries (the
 *      system prompt forbids anything else, forbids legal advice,
 *      forbids reimbursement promises, and forbids repeating or
 *      asking for PHI). When Gemini is missing or fails, the top
 *      entry's content is the answer, verbatim — deterministic,
 *      never invented.
 *   3. Otherwise the caller falls back to its clinic-data grounded
 *      answer, and finally to FALLBACK_PHRASE — the exact sentence
 *      the assistant must give outside the knowledge base.
 *
 * Logging: every turn is appended to ai_chat_logs (one row per chat
 * session id). Escalation creates an ai_support_tickets row with
 * priority 'high' and marks the log escalated. Super Admin is
 * notified ONLY for escalations — never for every chat.
 *
 * The widget NEVER auto-opens and NEVER pops up: the frontend opens
 * it only on the user's click (see public/agent.js + the Website 1
 * widget). The kill switch is ai_settings 'widget_enabled'.
 */

const { query } = require('./db');
const { loadKnowledge, searchKnowledge } = require('./support-knowledge');

/** The exact sentence for anything outside the knowledge base. */
const FALLBACK_PHRASE = 'I don’t have the exact answer to that—let me connect you with our live support specialist.';

/** Permanent widget warning (shown in both chat surfaces + Website 1). */
const PHI_WARNING = 'Never share patient names, Social Security numbers, or dates of birth here.';

/** Arabic-script characters (Urdu) — a message containing them is Urdu. */
const URDU_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

function isUrdu(text) {
  return typeof text === 'string' && URDU_RE.test(text);
}

function detectLang(text) {
  return isUrdu(text) ? 'ur' : 'en';
}

/* ------------------------------------------------------------------ */
/* PHI guard — obvious SSN patterns, blocked before the LLM and       */
/* before storage.                                                     */
/* ------------------------------------------------------------------ */

/** 123-45-6789, 123 45 6789, or a bare 9-digit run. */
const SSN_RE = /\b\d{3}[- ]\d{2}[- ]\d{4}\b|\b\d{9}\b/;
const SSN_MENTION_RE = /\b(ssn|social security(?: number)?)\b/i;

function containsSsn(text) {
  return typeof text === 'string' && SSN_RE.test(text);
}

function containsPhi(text) {
  return containsSsn(text) || (typeof text === 'string' && SSN_MENTION_RE.test(text));
}

const PHI_REFUSAL_EN = 'Please don’t share Social Security numbers or other personal information here — I can’t use it, and it isn’t safe to paste into a chat. Rephrase your question without any patient details and I’ll help.';
const PHI_REFUSAL_UR = 'براہ کرم یہاں سوشل سیکیورٹی نمبر یا کوئی ذاتی معلومات شیئر نہ کریں — میں اسے استعمال نہیں کر سکتا اور چیٹ میں پیسٹ کرنا محفوظ نہیں ہے۔ اپنی سوال مریض کی تفصیلات کے بغیر دوبارہ لکھیں، میں مدد کروں گا۔';

function phiRefusal(lang) {
  return lang === 'ur' ? PHI_REFUSAL_UR : PHI_REFUSAL_EN;
}

/** Redact anything SSN-shaped before a message is ever stored. */
function redactForLog(text) {
  return String(text || '')
    .replace(/\b\d{3}[- ]\d{2}[- ]\d{4}\b/g, '[redacted]')
    .replace(/\b\d{9}\b/g, '[redacted]');
}

/* ------------------------------------------------------------------ */
/* Gemini — KB-scoped only. Same model chain + per-model timeouts as  */
/* the existing agent (src/agent.js), but the system prompt carries   */
/* ONLY the matched knowledge entries. The model is forbidden from    */
/* using anything else, from giving legal advice, from promising      */
/* reimbursement, and from repeating or asking for PHI.                */
/* ------------------------------------------------------------------ */

const GEMINI_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const GEMINI_TIMEOUT_MS = 6000;
const GEMINI_INTERACTIONS_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.8-flash']);
const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

function geminiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

function geminiTimeoutMs() {
  const v = Number(process.env.GEMINI_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : GEMINI_TIMEOUT_MS;
}

function geminiLog(model, outcome, ms) {
  console.log(`[gemini] ${model} ${outcome} in ${ms}ms`);
}

function geminiUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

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

function kbSystemPrompt(lang, entries) {
  const kb = entries.map((e) => `### ${e.title}\n${e.content}`).join('\n\n');
  const langLine = lang === 'ur'
    ? 'Answer in Urdu.'
    : 'Answer in English.';
  return `You are Zenvy Support Assistant, a friendly Tier-1 Product & ABA Billing Guide for Zenvy Digitals, the ABA therapy billing software for US clinics. ${langLine} Keep it short and plain, and walk the user through the app screens step by step when the answer describes a flow.

RULES — never break these:
- Answer ONLY from the knowledge entries below. Never use any other fact, price, code, rate or policy. Never invent anything.
- If the entries do not cover the question, reply with EXACTLY this sentence and nothing else: "${FALLBACK_PHRASE}"
- Never repeat, ask for, or use patient names, Social Security numbers, dates of birth, or any personal health information. If the user shares any, refuse it and remind them not to share it.
- Never give legal advice. Never promise or guarantee insurance reimbursement or payment.

Knowledge entries:
${kb}`;
}

async function geminiKbChat({ message, entries, lang }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const system = kbSystemPrompt(lang, entries);
  const prompt = `User's question: ${message}`;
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
 * Answer from the knowledge base. Returns { kbMatched: false } when
 * no entry matches (the caller then tries its clinic-data grounded
 * answer, and finally FALLBACK_PHRASE). When entries match, the LLM
 * answers from those entries only; with no key (or a failed call)
 * the top entry's content is the answer, verbatim.
 */
async function answerFromKnowledge({ message, lang }) {
  const rows = await loadKnowledge();
  const entries = searchKnowledge(message, rows, 3);
  if (entries.length === 0) return { kbMatched: false };
  const ai = await geminiKbChat({ message, entries, lang: lang || detectLang(message) });
  if (ai) {
    return { kbMatched: true, answer: ai.text, mode: 'ai', aiConnected: true, model: ai.model, kbEntries: entries, note: null };
  }
  return {
    kbMatched: true,
    answer: entries[0].content,
    mode: 'grounded',
    aiConnected: geminiConfigured(),
    model: null,
    kbEntries: entries,
    note: geminiConfigured()
      ? 'AI chat is not connected right now — here is what the Zenvy guide says.'
      : 'AI chat is not connected yet — here is what the Zenvy guide says.',
  };
}

/* ------------------------------------------------------------------ */
/* Chat logging + escalation + kill switch. The ONLY writes this      */
/* module ever makes are to ai_chat_logs, ai_support_tickets and      */
/* ai_settings — its own tables. No billing table is ever touched.    */
/* ------------------------------------------------------------------ */

function newSessionId() {
  try {
    const crypto = require('node:crypto');
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* fall through */ }
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function validSessionId(v) {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 128 ? v.trim() : null;
}

function parseMessages(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

async function findChatLog(clinicId, sessionId) {
  if (clinicId === null || clinicId === undefined) {
    const { rows } = await query(
      'SELECT * FROM ai_chat_logs WHERE clinic_id IS NULL AND session_id = $1 ORDER BY id DESC LIMIT 1',
      [sessionId]
    );
    return rows[0] || null;
  }
  const { rows } = await query(
    'SELECT * FROM ai_chat_logs WHERE clinic_id = $1 AND session_id = $2 ORDER BY id DESC LIMIT 1',
    [clinicId, sessionId]
  );
  return rows[0] || null;
}

/**
 * Append one turn to the session's log row (insert on the first
 * turn). userMessage is stored REDACTED when it tripped the PHI
 * guard; the raw text never reaches the database.
 */
async function logSupportChatTurn({ clinicId, userId, sessionId, source, userMessage, answer, mode, escalated, phiBlocked }) {
  const sid = validSessionId(sessionId) || newSessionId();
  const now = new Date().toISOString();
  const userText = phiBlocked
    ? '[message removed — possible personal information]'
    : redactForLog(userMessage).slice(0, 2000);
  const userEntry = { role: 'user', text: userText, at: now, source: source || 'clinic' };
  const agentEntry = { role: 'agent', text: String(answer || '').slice(0, 4000), mode: mode || 'grounded', at: now };
  const existing = await findChatLog(clinicId ?? null, sid);
  if (!existing) {
    const { rows } = await query(
      `INSERT INTO ai_chat_logs (clinic_id, user_id, session_id, messages, started_at, ended_at, escalated)
       VALUES ($1, $2, $3, $4, now(), now(), $5) RETURNING *`,
      [clinicId ?? null, userId ?? null, sid, JSON.stringify([userEntry, agentEntry]), Boolean(escalated)]
    );
    return rows[0];
  }
  const messages = parseMessages(existing.messages);
  messages.push(userEntry, agentEntry);
  const { rows } = await query(
    'UPDATE ai_chat_logs SET messages = $1, ended_at = now(), escalated = $2 WHERE id = $3 RETURNING *',
    [JSON.stringify(messages), Boolean(escalated) || Boolean(existing.escalated), existing.id]
  );
  return rows[0];
}

/**
 * Human escalation: create a priority ticket from a chat session.
 * The summary is built server-side from the stored log (first user
 * question + last agent answer), so the frontend never invents it.
 * Super Admin is notified ONLY for these tickets — never for chats.
 */
async function createSupportTicket({ clinicId, userId, sessionId, summary, contactName, contactEmail }) {
  const sid = validSessionId(sessionId);
  let log = null;
  if (sid) log = await findChatLog(clinicId ?? null, sid);
  let text = typeof summary === 'string' && summary.trim() ? summary.trim().slice(0, 2000) : '';
  if (!text && log) {
    const messages = parseMessages(log.messages);
    const firstUser = messages.find((m) => m.role === 'user');
    const lastAgent = [...messages].reverse().find((m) => m.role === 'agent');
    const parts = [];
    if (firstUser) parts.push(`First question: ${firstUser.text}`);
    if (lastAgent) parts.push(`Last answer: ${lastAgent.text}`);
    text = parts.join('\n').slice(0, 2000) || 'Support chat escalation — no messages stored.';
  }
  if (!text) text = 'Support chat escalation — no summary provided.';
  const { rows } = await query(
    `INSERT INTO ai_support_tickets (clinic_id, user_id, chat_log_id, summary, contact_name, contact_email, status, priority)
     VALUES ($1, $2, $3, $4, $5, $6, 'open', 'high') RETURNING *`,
    [
      clinicId ?? null, userId ?? null, log ? log.id : null, text,
      contactName ? String(contactName).slice(0, 200) : null,
      contactEmail ? String(contactEmail).slice(0, 200) : null,
    ]
  );
  if (log) {
    await query('UPDATE ai_chat_logs SET escalated = TRUE WHERE id = $1', [log.id]);
  }
  return rows[0];
}

async function getWidgetEnabled() {
  try {
    const { rows } = await query("SELECT value FROM ai_settings WHERE key = 'widget_enabled'");
    if (rows.length === 0) return true;
    return String(rows[0].value).toLowerCase() === 'true';
  } catch {
    return true;
  }
}

async function setWidgetEnabled(enabled) {
  const value = enabled ? 'true' : 'false';
  await query(
    `INSERT INTO ai_settings (key, value, updated_at) VALUES ('widget_enabled', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [value]
  );
  return enabled;
}

function normalizeQuestion(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * Most-asked questions: the first user message of each session,
 * normalised and counted, best first. Computed in JS (a few hundred
 * rows at most) so the SQL stays portable.
 */
async function mostAskedQuestions(limit) {
  const { rows } = await query(
    'SELECT session_id, messages FROM ai_chat_logs ORDER BY started_at DESC LIMIT 500'
  );
  const counts = new Map();
  for (const row of rows) {
    const messages = parseMessages(row.messages);
    const first = messages.find((m) => m.role === 'user');
    if (!first || !first.text || /^\[message removed/.test(first.text)) continue;
    const q = normalizeQuestion(first.text);
    if (!q) continue;
    counts.set(q, (counts.get(q) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([question, count]) => ({ question, count }))
    .sort((a, b) => b.count - a.count || a.question.localeCompare(b.question))
    .slice(0, limit || 20);
}

module.exports = {
  FALLBACK_PHRASE,
  PHI_WARNING,
  PHI_REFUSAL_EN,
  PHI_REFUSAL_UR,
  isUrdu,
  detectLang,
  containsSsn,
  containsPhi,
  phiRefusal,
  redactForLog,
  geminiConfigured,
  kbSystemPrompt,
  answerFromKnowledge,
  newSessionId,
  validSessionId,
  findChatLog,
  logSupportChatTurn,
  createSupportTicket,
  getWidgetEnabled,
  setWidgetEnabled,
  normalizeQuestion,
  mostAskedQuestions,
};
