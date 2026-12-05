'use strict';

/**
 * AI Support Assistant — closed knowledge base (Pass 23).
 *
 * The assistant answers ONLY from active rows in ai_knowledge (plus
 * the clinic's own read-only data for denials/AR/authorizations,
 * handled by the injected grounded answer in src/support-chat.js).
 * Nothing here writes, nothing here calls the LLM, nothing here
 * touches any clinic billing table — SELECT on ai_knowledge only.
 *
 * Retrieval is deliberately simple and deterministic: tokenise the
 * question, drop stopwords, score each active entry by token
 * overlap (title tokens count 3, content tokens count 1), and
 * return the best entries above threshold. A deterministic scorer
 * means the same question always gets the same entries, the tests
 * can pin it, and there is no embedding service to pay for or leak
 * data to. Super Admin edits the entries from the AI Knowledge &
 * Chat Logs panel — no code change, no redeploy.
 */

const { query } = require('./db');

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she', 'it', 'its',
  'this', 'that', 'these', 'those', 'there', 'here', 'what', 'which',
  'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'do', 'does',
  'did', 'can', 'could', 'should', 'would', 'will', 'shall', 'may',
  'might', 'must', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from',
  'by', 'and', 'or', 'but', 'not', 'no', 'yes', 'please', 'tell', 'show',
  'get', 'set', 'up', 'about', 'into', 'over', 'under', 'as', 'if', 'then',
  'so', 'an', 'am', 'are', 'have', 'has', 'had', 'need', 'want', 'like',
  'just', 'also', 'very', 'really', 'much', 'many', 'more', 'most',
  'some', 'any', 'all', 'each', 'every', 'both', 'either', 'neither',
  'one', 'two', 'first', 'second', 'new',
]);

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function scoreEntry(tokens, entry) {
  const titleTokens = new Set(tokenize(entry.title));
  const contentTokens = new Set(tokenize(entry.content));
  let titleHits = 0;
  let contentHits = 0;
  for (const t of new Set(tokens)) {
    if (titleTokens.has(t)) titleHits += 1;
    else if (contentTokens.has(t)) contentHits += 1;
  }
  return { score: titleHits * 3 + contentHits, titleHits, contentHits };
}

/**
 * Search the active knowledge base. Returns up to `limit` entries,
 * best first, each with { id, title, content, category, score }.
 * An entry matches only when at least one title token hit OR the
 * content score reaches 5 — a question that shares only a stray
 * word ("claim" in passing) must not match.
 */
function searchKnowledge(question, rows, limit) {
  const tokens = tokenize(question);
  if (tokens.length === 0) return [];
  const scored = rows
    .filter((r) => r.is_active !== false)
    .map((r) => ({ row: r, ...scoreEntry(tokens, r) }))
    .filter((s) => s.titleHits >= 1 || s.score >= 5)
    .sort((a, b) => b.score - a.score || a.row.id - b.row.id)
    .slice(0, limit || 3);
  return scored.map((s) => ({
    id: s.row.id,
    title: s.row.title,
    content: s.row.content,
    category: s.row.category,
    score: s.score,
  }));
}

async function loadKnowledge(q) {
  const run = q || query;
  const { rows } = await run(
    'SELECT id, title, content, category, is_active FROM ai_knowledge WHERE is_active = TRUE ORDER BY id ASC'
  );
  return rows;
}

module.exports = { tokenize, scoreEntry, searchKnowledge, loadKnowledge, STOPWORDS };
