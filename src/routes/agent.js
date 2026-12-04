'use strict';

/**
 * Zenvy Agent routes (Pass 11).
 *
 *   POST /api/clinics/:clinicId/agent/brief   — daily brief
 *   POST /api/clinics/:clinicId/agent/chat    — Q&A { message }
 *   GET  /api/clinics/:clinicId/agent/watch   — proactive watch list
 *   POST /api/clinics/:clinicId/agent/actions — do a task { action, params }
 *   POST /api/clinics/:clinicId/agent/tasks   — start a task in plain words { message } → 202
 *   GET  /api/clinics/:clinicId/agent/tasks   — list tasks, newest first
 *   GET  /api/clinics/:clinicId/agent/tasks/:id — one task + steps + result
 *
 * The task routes (Pass 12) are the task-run model: the owner gives a
 * job in plain words and the agent does the whole multi-step job
 * itself, in the background, reporting back in the panel. Starting a
 * task returns 202 immediately; the steps run asynchronously from
 * src/agent-tasks.js (DB-backed, so they survive a frozen serverless
 * instance), and polling the status endpoint resumes a task whose
 * updated_at went stale. Task starts + completions are audited
 * (entity 'agent_task'). Starting a task is a write — viewers are
 * read-only (403), same rule as every other write route.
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
const { getClientIp } = require('../security');
const {
  gatherClinicFacts,
  buildWatch,
  buildBrief,
  chatWithAgent,
  ACTION_NAMES,
  WRITE_ACTIONS,
  runAction,
} = require('../agent');
const {
  createAgentTask,
  listTasks,
  getTaskWithSteps,
  runTaskInBackground,
  maybeResumeTask,
} = require('../agent-tasks');

const router = express.Router({ mergeParams: true });
router.use(requireAuth, loadClinic, requireActiveSubscription);

/** Daily brief — short owner brief, top 3 actions, money at stake. */
router.post('/brief', async (req, res, next) => {
  try {
    const lang = req.body && req.body.lang === 'ur' ? 'ur' : 'en';
    const facts = await gatherClinicFacts(req.clinic.id);
    const brief = buildBrief(facts, lang);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'agent', entityId: null,
      action: 'brief', detail: { lang, open_denials: facts.openDenials, open_ar: facts.openAr, money_at_stake: brief.moneyAtStake },
    });
    res.json({
      ok: true,
      brief,
      watch: buildWatch(facts),
      mode: 'grounded',
      // Pass 13.3 (issue 5): the brief never checks the chat LLM, so
      // it must not claim anything about the chat connection — no
      // aiConnected field, and a neutral note that only describes the
      // brief itself. The old note ("AI chat is not connected right
      // now/yet") contradicted the floating panel whenever the chat
      // LLM did answer.
      note: 'This brief is built from your clinic’s real data.',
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
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'agent', entityId: null,
      action: 'chat', detail: { lang: turn.lang, mode: turn.mode, message_preview: message.slice(0, 200) },
    });
    res.json({ ok: true, answer: turn.answer, lang: turn.lang, mode: turn.mode, aiConnected: turn.aiConnected, model: turn.model || null, note: turn.note || null, tables: turn.tables || [], followUps: turn.followUps || [] });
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
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'agent', entityId: null,
      action: 'watch', detail: { items: watch.length, urgent: watch.filter((w) => w.severity === 'urgent').length },
    });
    res.json({ ok: true, watch, counts: { openDenials: facts.openDenials, openAr: facts.openAr, openArClaims: facts.openArClaims, expiringAuths: facts.expiringAuths.length } });
  } catch (err) {
    next(err);
  }
});

/**
 * Agent tab panel (Pass 13.4) — ONE call for the whole first render.
 * renderAgent() used to fire GET /agent/watch (a full gather) AND
 * then wireAgentPanel() fired GET /agent/tasks (a list with an N+1
 * steps read per task) — two serverless invocations, each with its
 * own auth + clinic load + cold start, landing together on the
 * 15-slot pooler. The tab sat on a skeleton for ~20s live. This
 * endpoint gathers once and lists tasks once, in a single invocation
 * (same watch audit row as /watch, so the audit log is unchanged).
 * The 1s task poll keeps using GET /tasks on its own — polling must
 * stay cheap and must not re-run the gather every second.
 */
router.get('/panel', async (req, res, next) => {
  try {
    const [facts, tasks] = await Promise.all([
      gatherClinicFacts(req.clinic.id),
      listTasks(req.clinic.id, 20),
    ]);
    const watch = buildWatch(facts);
    await audit(query, {
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'agent', entityId: null,
      action: 'watch', detail: { items: watch.length, urgent: watch.filter((w) => w.severity === 'urgent').length },
    });
    res.json({
      ok: true,
      watch,
      counts: { openDenials: facts.openDenials, openAr: facts.openAr, openArClaims: facts.openArClaims, expiringAuths: facts.expiringAuths.length },
      tasks,
      generatedAt: new Date().toISOString(),
    });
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
      ip: getClientIp(req),
      actor: req.user, clinicId: req.clinic.id, entity: 'agent_action', entityId: null,
      action, detail: { needs_owner_approval: done.needsOwnerApproval, result_summary: summarize(action, done.result) },
    });
    res.json({ ok: true, action, result: done.result, needsOwnerApproval: done.needsOwnerApproval, approvalNote: done.approvalNote });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ */
/* Task-run model (Pass 12) — plain-words jobs, done in the           */
/* background, reported back in the agent panel.                       */
/* ------------------------------------------------------------------ */

/**
 * Start a task. Body: { message } — plain words, e.g. "appeal this
 * denial" or "prepare my weekly report". Returns 202 with the task
 * immediately; the steps run asynchronously (see src/agent-tasks.js).
 * Viewers are read-only (403) — starting a task can create drafts
 * and change claim states, so it is a write like any other.
 */
router.post('/tasks', async (req, res, next) => {
  try {
    if (req.user.role === 'viewer') {
      throw new ApiError(403, 'Viewer accounts are read-only — ask your clinic owner for a Biller login to make changes.');
    }
    const message = req.body && typeof req.body.message === 'string' ? req.body.message.trim() : '';
    if (!message) throw new ApiError(400, 'Tell Zenvy Agent what to do, in plain words — for example "appeal this denial" or "prepare my weekly report".');
    if (message.length > 2000) throw new ApiError(400, 'Message is too long — keep it under 2000 characters.');
    const created = await createAgentTask({ clinic: req.clinic, actor: req.user, message });
    runTaskInBackground(created.task.id);
    res.status(202).json({ ok: true, task: created.task });
  } catch (err) {
    next(err);
  }
});

/** List this clinic's tasks, newest first, with step progress. */
router.get('/tasks', async (req, res, next) => {
  try {
    const tasks = await listTasks(req.clinic.id, 20);
    res.json({ ok: true, tasks });
  } catch (err) {
    next(err);
  }
});

/**
 * One task + its steps + the completion report. Poll this while a
 * task is running: if the task is 'queued'/'running' and its
 * updated_at went stale (the instance working it froze), the poll
 * resumes it from the first step that is not done.
 */
router.get('/tasks/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Send a valid task ID.');
    let task = await getTaskWithSteps(id, req.clinic.id);
    if (!task) throw new ApiError(404, 'Task not found in this clinic.');
    if (maybeResumeTask(task)) {
      // A resume was kicked off — return the current state; the next
      // poll shows the resumed progress.
      task = await getTaskWithSteps(id, req.clinic.id);
    }
    res.json({ ok: true, task });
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
    case 'prepare-call':
      return {
        script_available: !!(result.script && result.script.available),
        script_kind: result.script ? result.script.kind : null,
        claim_id: result.script ? result.script.claimId : null,
        denial_code: result.script ? result.script.denialCode : null,
      };
    default:
      return {};
  }
}

module.exports = router;
