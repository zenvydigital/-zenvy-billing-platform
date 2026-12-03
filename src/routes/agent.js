'use strict';

/**
 * Zenvy Agent routes (Pass 11).
 *
 *   POST /api/clinics/:clinicId/agent/brief   — daily brief
 *   POST /api/clinics/:clinicId/agent/chat    — Q&A { message }
 *   GET  /api/clinics/:clinicId/agent/watch   — proactive watch list
 *   POST /api/clinics/:clinicId/agent/actions — do a task { action, params }
 *
 * Every route is behind requireAuth + loadClinic, exactly like the
 * rest of the app: a clinic user only ever touches their own clinic
 * (403 on any other clinic), and every number the agent quotes comes
 * from that clinic's rows only. Every agent action is audited via
 * the existing audit helper (entity 'agent' / 'agent_action').
 *
 * Actions are an orchestrator over existing capabilities (see
 * src/agent.js runAction): appeal drafts via the shared
 * createAppealDraftForDenial path, batch eligibility via the shared
 * createBatchVerifications path, scrubbing via runScrub, the weekly
 * report via getWeeklyReport, the digest preview via composeDigest.
 * The agent PREPARES work and ASKS — it never submits to a payer or
 * clearinghouse, never records a payment, never deletes anything,
 * and never files an appeal draft. Each action answer carries
 * needsOwnerApproval + approvalNote naming what the owner must
 * still do.
 */

const express = require('express');
const { query } = require('../db');
const { ApiError } = require('../util');
const { requireAuth, loadClinic, requireActiveSubscription } = require('../middleware');
const { audit } = require('../audit');
const {
  geminiConfigured,
  gatherClinicFacts,
  buildWatch,
  buildBrief,
  chatWithAgent,
  ACTION_NAMES,
  WRITE_ACTIONS,
  runAction,
} = require('../agent');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

/** Daily brief — short owner brief, top 3 actions, money at stake. */
router.post('/brief', async (req, res, next) => {
  try {
    const lang = req.body && req.body.lang === 'ur' ? 'ur' : 'en';
    const facts = await gatherClinicFacts(req.clinic.id);
    const brief = buildBrief(facts, lang);
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'agent', entityId: null,
      action: 'brief', detail: { lang, open_denials: facts.openDenials, open_ar: facts.openAr, money_at_stake: brief.moneyAtStake },
    });
    res.json({
      ok: true,
      brief,
      watch: buildWatch(facts),
      mode: 'grounded',
      aiConnected: geminiConfigured(),
      note: geminiConfigured()
        ? 'AI chat is not connected right now — this brief is built from your clinic’s real data.'
        : 'AI chat is not connected yet — this brief is built from your clinic’s real data.',
    });
  } catch (err) {
    next(err);
  }
});

/** Q&A — answer the owner's question from their clinic's real data only. */
router.post('/chat', async (req, res, next) => {
  try {
    const message = req.body && typeof req.body.message === 'string' ? req.body.message.trim() : '';
    if (!message) throw new ApiError(400, 'Send a message to ask Zenvy Agent.');
    if (message.length > 2000) throw new ApiError(400, 'Message is too long — keep it under 2000 characters.');
    const facts = await gatherClinicFacts(req.clinic.id);
    const turn = await chatWithAgent({ message, facts });
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'agent', entityId: null,
      action: 'chat', detail: { lang: turn.lang, mode: turn.mode, message_preview: message.slice(0, 200) },
    });
    res.json({ ok: true, answer: turn.answer, lang: turn.lang, mode: turn.mode, aiConnected: turn.aiConnected, model: turn.model || null, note: turn.note || null });
  } catch (err) {
    next(err);
  }
});

/** Proactive watch list — new denials, old AR, expiring auths. */
router.get('/watch', async (req, res, next) => {
  try {
    const facts = await gatherClinicFacts(req.clinic.id);
    const watch = buildWatch(facts);
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'agent', entityId: null,
      action: 'watch', detail: { items: watch.length, urgent: watch.filter((w) => w.severity === 'urgent').length },
    });
    res.json({ ok: true, watch, counts: { openDenials: facts.openDenials, openAr: facts.openAr, openArClaims: facts.openArClaims, expiringAuths: facts.expiringAuths.length } });
  } catch (err) {
    next(err);
  }
});

/**
 * Do a task. Body: { action, params }.
 * Write actions (appeal-letter, batch-eligibility, scrub-claims)
 * need owner/biller — viewers are read-only, same rule as every
 * other write route. Unknown actions are refused (400) before
 * anything runs. Every action is audited with its result summary.
 */
router.post('/actions', async (req, res, next) => {
  try {
    const action = req.body && req.body.action;
    if (typeof action !== 'string' || !ACTION_NAMES.includes(action)) {
      throw new ApiError(400, `Unknown action "${action}". Available: ${ACTION_NAMES.join(', ')}.`);
    }
    if (WRITE_ACTIONS.has(action) && req.user.role === 'viewer') {
      throw new ApiError(403, 'Viewer accounts are read-only — ask your clinic owner for a Biller login to make changes.');
    }
    const params = (req.body && req.body.params && typeof req.body.params === 'object') ? req.body.params : {};
    const done = await runAction(action, params, req.clinic, req.user);
    await audit(query, {
      actor: req.user, clinicId: req.clinic.id, entity: 'agent_action', entityId: null,
      action, detail: { needs_owner_approval: done.needsOwnerApproval, result_summary: summarize(action, done.result) },
    });
    res.json({ ok: true, action, result: done.result, needsOwnerApproval: done.needsOwnerApproval, approvalNote: done.approvalNote });
  } catch (err) {
    next(err);
  }
});

/** Small, safe summary of an action result for the audit log. */
function summarize(action, result) {
  if (!result || typeof result !== 'object') return {};
  switch (action) {
    case 'appeal-letter':
      return { denial_id: result.denialId, draft_id: result.draft ? result.draft.id : null, template: result.template, draft_status: result.draft ? result.draft.status : null };
    case 'batch-eligibility':
      return result.summary || {};
    case 'ar-follow-up':
      return { oldest_first_claim: result.oldestFirst, prioritized: (result.prioritized || []).length, total_open_ar: result.totalOpenAr };
    case 'scrub-claims':
      return { checked: result.checked, passed: result.passed, failed: result.failed, marked_ready: result.markedReady };
    case 'auth-renewals':
      return { expiring: result.expiring };
    case 'weekly-report':
      return {
        week_claims_created: result.report && result.report.week ? result.report.week.claimsCreated : null,
        week_recovered: result.report && result.report.week ? result.report.week.recovered : null,
        digest_items: (result.digestItems || []).length,
      };
    default:
      return {};
  }
}

module.exports = router;
