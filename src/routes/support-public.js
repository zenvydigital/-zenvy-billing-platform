'use strict';

/**
 * Public Support Assistant endpoints — Website 1 (Pass 23).
 *
 * Mounted at /api/public/support (see src/app.js). No login: this is
 * the marketing site's widget, so anyone on zenvydigitals.online can
 * ask how-to questions. The endpoint is READ-ONLY by construction —
 * it calls the same support-chat backend as the in-app chat, with NO
 * clinic context at all: no clinic id, no user id, no patient data,
 * no claim data. It can never return clinic data because it never
 * sees any.
 *
 *   POST /chat     — { message, sessionId? } → KB answer or the exact
 *                     fallback phrase. 5/hour per IP + honeypot.
 *   POST /escalate — { sessionId, name?, email? } → priority ticket
 *                     (status 'open', priority 'high').
 *   GET  /status   — { widgetEnabled } — the widget hides itself
 *                     when the kill switch is off.
 *
 * CORS: the website is a static site on another origin, so these
 * three routes answer CORS for the allowlisted website origins
 * ONLY (https://zenvydigitals.online + www). Every other origin
 * gets no CORS headers, so a browser refuses the cross-origin call.
 * No other route in the app answers CORS — the app API stays
 * same-origin.
 */

const express = require('express');
const { ApiError } = require('../util');
const {
  FALLBACK_PHRASE,
  containsPhi,
  phiRefusal,
  detectLang,
  answerFromKnowledge,
  logSupportChatTurn,
  createSupportTicket,
  getWidgetEnabled,
  newSessionId,
  validSessionId,
} = require('../support-chat');

const router = express.Router();

const ALLOWED_ORIGINS = new Set([
  'https://zenvydigitals.online',
  'https://www.zenvydigitals.online',
]);

function corsFor(req, res) {
  const origin = String(req.headers.origin || '');
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

router.use((req, res, next) => {
  corsFor(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
});

// Anti-abuse (same shape as the other public endpoints): max 5
// attempts per hour per IP, in-memory. The client IP is the first
// X-Forwarded-For entry (Vercel sets it), falling back to req.ip.
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const attemptsByIp = new Map();

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const list = (attemptsByIp.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (list.length >= RATE_LIMIT_MAX) return true;
  list.push(now);
  attemptsByIp.set(ip, list);
  return false;
}

/** A filled honeypot field means a bot — refused with a generic 400 (never named). */
function honeypotFilled(req) {
  return String((req.body && req.body.website) || '').trim() !== '';
}

function cleanMessage(req) {
  const message = req.body && typeof req.body.message === 'string' ? req.body.message.trim() : '';
  if (!message) throw new ApiError(400, 'Send a message to ask Zenvy Support.');
  if (message.length > 2000) throw new ApiError(400, 'Message is too long — keep it under 2000 characters.');
  return message;
}

async function requireWidgetOn(req, res, next) {
  try {
    if (!(await getWidgetEnabled())) {
      throw new ApiError(503, 'Support chat is turned off right now — please email billing@zenvydigitals.online instead.');
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

router.get('/status', async (req, res, next) => {
  try {
    res.json({ ok: true, widgetEnabled: await getWidgetEnabled() });
  } catch (err) {
    next(err);
  }
});

router.post('/chat', requireWidgetOn, async (req, res, next) => {
  try {
    if (honeypotFilled(req)) throw new ApiError(400, 'Something went wrong — please try again.');
    if (rateLimited(clientIp(req))) {
      throw new ApiError(429, 'Too many questions right now — please wait a little and try again.');
    }
    const message = cleanMessage(req);
    const lang = detectLang(message);
    const sessionId = validSessionId(req.body && req.body.sessionId) || newSessionId();
    if (containsPhi(message)) {
      const refusal = phiRefusal(lang);
      await logSupportChatTurn({
        clinicId: null, userId: null, sessionId, source: 'website',
        userMessage: message, answer: refusal, mode: 'grounded', phiBlocked: true,
      });
      return res.json({ ok: true, answer: refusal, lang, mode: 'grounded', aiConnected: false, model: null, sessionId, phiBlocked: true });
    }
    const kb = await answerFromKnowledge({ message, lang });
    if (kb.kbMatched) {
      await logSupportChatTurn({
        clinicId: null, userId: null, sessionId, source: 'website',
        userMessage: message, answer: kb.answer, mode: kb.mode,
      });
      return res.json({
        ok: true, answer: kb.answer, lang, mode: kb.mode,
        aiConnected: kb.aiConnected, model: kb.model || null, note: kb.note || null, sessionId,
      });
    }
    await logSupportChatTurn({
      clinicId: null, userId: null, sessionId, source: 'website',
      userMessage: message, answer: FALLBACK_PHRASE, mode: 'grounded',
    });
    return res.json({ ok: true, answer: FALLBACK_PHRASE, lang, mode: 'grounded', aiConnected: false, model: null, sessionId });
  } catch (err) {
    next(err);
  }
});

router.post('/escalate', requireWidgetOn, async (req, res, next) => {
  try {
    if (honeypotFilled(req)) throw new ApiError(400, 'Something went wrong — please try again.');
    if (rateLimited(clientIp(req))) {
      throw new ApiError(429, 'Too many requests right now — please wait a little and try again.');
    }
    const sessionId = validSessionId(req.body && req.body.sessionId);
    if (!sessionId) throw new ApiError(400, 'Send the chat session to escalate.');
    const ticket = await createSupportTicket({
      clinicId: null,
      userId: null,
      sessionId,
      summary: typeof req.body.summary === 'string' ? req.body.summary : '',
      contactName: typeof req.body.name === 'string' ? req.body.name : '',
      contactEmail: typeof req.body.email === 'string' ? req.body.email : '',
    });
    res.json({ ok: true, ticketId: ticket.id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
