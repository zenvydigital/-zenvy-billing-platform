'use strict';

/**
 * Zenvy Agent task-run model (Pass 12).
 *
 * Rza's direction: the agent must work like Muse works on tasks — a
 * real working assistant, not a chatbot. The owner gives a task in
 * PLAIN WORDS ("appeal this denial", "check eligibility for these
 * patients", "prepare my weekly report") and the agent DOES the whole
 * multi-step task itself using the app's real APIs/data — breaking it
 * into steps, executing each one, showing progress, and reporting
 * back with the result when done.
 *
 * HOW IT WORKS (honest, buildable on this stack — the app runs on
 * serverless, so a background job must survive frozen instances):
 *
 *   - DB-backed tasks (migration 020): agent_tasks + agent_task_steps.
 *     Starting a task returns 202 with the task id immediately; the
 *     server continues the steps asynchronously (fire-and-forget
 *     in-process). Every step is quick and IDEMPOTENT, so re-running
 *     one never repeats a side effect (an appeal draft that already
 *     exists for the denial is reused, batch eligibility already
 *     dedupes, scrubbing the same claim twice gives the same result).
 *   - RESUME: the status endpoint resumes a stuck task. If a task is
 *     'running'/'queued' and its updated_at is older than STALE_MS
 *     (30s) — i.e. the instance that was working it froze or died —
 *     the next poll kicks execution off again from the first step
 *     that is not 'done'. An in-memory `runningTasks` set stops two
 *     executions of the same task overlapping in one process.
 *   - LONG TASKS run in the background while the owner uses other
 *     tabs; the panel polls the status endpoint and shows progress
 *     ("step 2 of 3") plus the completion report.
 *   - PROACTIVE: watch-list items carry a one-tap Run that starts
 *     the matching task (see public/agent.js).
 *
 * EXECUTION reuses the existing orchestrator — src/agent.js
 * runAction() + gatherClinicFacts() + buildBrief(). Nothing here
 * reimplements billing logic. Each action becomes one or more steps.
 *
 * INTENT parsing is DATA-GROUNDED keyword matching (no LLM needed;
 * Gemini optional later). Unknown input completes as 'done' with a
 * result that plainly says what it did NOT understand and lists what
 * it CAN do — it never hallucinates an action.
 *
 * GUARDRAILS (unchanged from Pass 11): nothing irreversible (no real
 * payer submissions, no payments, no deletes) without the owner's
 * explicit approval. Every action is prepared, never sent; every task
 * start + completion is audited (entity 'agent_task'); everything is
 * clinic-scoped (a task only ever touches its own clinic's rows).
 */

const { query } = require('./db');
const { audit } = require('./audit');
const { runAction, gatherClinicFacts, buildBrief, buildCallScript } = require('./agent');

/** A 'running'/'queued' task untouched for longer than this is treated as stuck and resumed on the next poll. */
const STALE_MS = 30 * 1000;

/**
 * Pass 13.3, issue 4: the note shown when a Done appeal task's draft
 * no longer exists (the 2 Dec demo wipe deleted the draft but left
 * the task, so the panel showed a stale Done). The task is NOT
 * deleted or failed — the work did happen — but the UI must never
 * present it as if the draft still exists.
 */
const DRAFT_MISSING_NOTE = 'The draft this task made was removed with the sample data — run the task again.';

/** Task ids currently executing in this process — stops double-runs. */
const runningTasks = new Set();

/* ------------------------------------------------------------------ */
/* Intent parsing — data-grounded keyword matching, no LLM.            */
/* ------------------------------------------------------------------ */

const CAPABILITIES = [
  'Appeal a denial — "appeal this denial" or "appeal denial 12"',
  'Check eligibility — "check eligibility for these patients"',
  'Prepare the weekly report — "prepare my weekly report"',
  'Scrub claims — "scrub my claims" or "check claims"',
  'Follow up AR — "follow up on old AR"',
  'Authorization renewals — "which authorizations are expiring"',
  'Daily brief — "how are we doing" or "give me a brief"',
  // Prepare a call is a SCRIPT only — the agent never dials anyone.
  'Prepare a call — "prepare a call about the oldest denial" (a phone script from your real data; you make the call)',
];

function parseIntent(message) {
  const raw = typeof message === 'string' ? message.trim() : '';
  const m = raw.toLowerCase();
  const numAfter = (re) => {
    const hit = m.match(re);
    return hit ? Number(hit[1]) : null;
  };
  const allNumsAfter = (re) => {
    const out = [];
    let hit;
    const g = new RegExp(re.source, 'gi');
    while ((hit = g.exec(m)) !== null) out.push(Number(hit[1]));
    return [...new Set(out)].filter((n) => Number.isInteger(n) && n > 0);
  };
  const unknown = (capabilities) => ({
    kind: 'unknown',
    action: null,
    params: {},
    title: raw.length > 60 ? `Task: "${raw.slice(0, 57)}…"` : `Task: "${raw}"`,
    unknown: true,
    capabilities,
  });

  // Prepare a call FIRST: "prepare a call about the oldest AR" also
  // contains 'ar' and "about the oldest denial" contains 'denial' —
  // the call intent must win over the AR/appeal intents below.
  if (m.includes('prepare a call') || m.includes('call script') || m.includes('phone script')
    || (m.includes('call') && m.includes('payer'))) {
    return {
      kind: 'prepare-call',
      action: 'prepare-call',
      params: {},
      title: 'Prepare a payer call script',
      unknown: false,
    };
  }
  if (/\bappeal\b/.test(m)) {
    const denialId = numAfter(/denial\s*#?\s*(\d+)/);
    return {
      kind: 'appeal-letter',
      action: 'appeal-letter',
      params: denialId ? { denialId } : {},
      title: denialId ? `Appeal denial #${denialId}` : 'Appeal the oldest open denial',
      unknown: false,
    };
  }
  if (m.includes('eligib')) {
    return {
      kind: 'batch-eligibility',
      action: 'batch-eligibility',
      params: {},
      title: 'Check eligibility for active patients',
      unknown: false,
    };
  }
  if (m.includes('weekly report') || /\breport\b/.test(m)) {
    return {
      kind: 'weekly-report',
      action: 'weekly-report',
      params: {},
      title: 'Prepare the weekly report',
      unknown: false,
    };
  }
  if (m.includes('scrub') || m.includes('check claims') || m.includes('check my claims')) {
    const claimIds = allNumsAfter(/claim\s*#?\s*(\d+)/);
    return {
      kind: 'scrub-claims',
      action: 'scrub-claims',
      params: claimIds.length ? { claimIds } : {},
      title: claimIds.length === 1
        ? `Scrub claim #${claimIds[0]}`
        : claimIds.length > 1
          ? `Scrub claims #${claimIds.join(', #')}`
          : 'Scrub draft and ready claims',
      unknown: false,
    };
  }
  if (/\bar\b/.test(m) || m.includes('follow up') || m.includes('follow-up') || m.includes('chase') || m.includes('unpaid') || m.includes('aging') || m.includes('ageing')) {
    const claimId = numAfter(/claim\s*#?\s*(\d+)/);
    return {
      kind: 'ar-follow-up',
      action: 'ar-follow-up',
      params: claimId ? { claimId } : {},
      title: claimId ? `Follow up claim #${claimId}` : 'Follow up old AR',
      unknown: false,
    };
  }
  if (m.includes('auth')) {
    return {
      kind: 'auth-renewals',
      action: 'auth-renewals',
      params: {},
      title: 'Prepare authorization renewal checklists',
      unknown: false,
    };
  }
  if (m.includes('brief') || m.includes('summary') || m.includes('how are we') || m.includes('how is the clinic') || m.includes('how are things')) {
    return {
      kind: 'brief',
      action: null,
      params: {},
      title: 'Daily brief',
      unknown: false,
    };
  }
  return unknown(CAPABILITIES);
}

/* ------------------------------------------------------------------ */
/* Step plans — one step list per kind.                                */
/* ------------------------------------------------------------------ */

const STEP_PLANS = {
  'appeal-letter': ['Find the denial', 'Draft the appeal letter', 'Prepare the completion report'],
  'batch-eligibility': ['Find active patients', 'Create pending eligibility checks', 'Prepare the completion report'],
  'weekly-report': ['Gather the week’s numbers', 'Prepare the completion report'],
  'scrub-claims': ['Find draft and ready claims', 'Scrub each claim', 'Prepare the completion report'],
  'ar-follow-up': ['Gather open AR', 'Draft the follow-up', 'Prepare the completion report'],
  'auth-renewals': ['Find expiring authorizations', 'Prepare the completion report'],
  'prepare-call': ['Find what to call about', 'Write the phone script', 'Prepare the completion report'],
  brief: ['Gather the clinic’s numbers', 'Write the brief'],
  unknown: ['Understand the request'],
};

/* ------------------------------------------------------------------ */
/* Small DB helpers (JSONB comes back as an object or a string).        */
/* ------------------------------------------------------------------ */

function fromJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
}

function publicTask(row, steps) {
  if (!row) return null;
  const doneSteps = (steps || []).filter((s) => s.status === 'done').length;
  return {
    id: row.id,
    clinicId: row.clinic_id,
    kind: row.kind,
    title: row.title,
    input: fromJson(row.input, {}),
    status: row.status,
    result: fromJson(row.result, null),
    error: row.error || null,
    stepsTotal: (steps || []).length,
    stepsDone: doneSteps,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    steps: (steps || []).map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      detail: fromJson(s.detail, null),
    })),
  };
}

async function loadTask(taskId) {
  const { rows } = await query('SELECT * FROM agent_tasks WHERE id = $1', [taskId]);
  return rows[0] || null;
}

async function loadSteps(taskId) {
  const { rows } = await query('SELECT * FROM agent_task_steps WHERE task_id = $1 ORDER BY id ASC', [taskId]);
  return rows;
}

async function touchTask(taskId) {
  await query('UPDATE agent_tasks SET updated_at = now() WHERE id = $1', [taskId]);
}

async function setStepStatus(stepId, status, detail) {
  await query(
    'UPDATE agent_task_steps SET status = $1, detail = $2, updated_at = now() WHERE id = $3',
    [status, detail === undefined || detail === null ? null : JSON.stringify(detail), stepId]
  );
}

/* ------------------------------------------------------------------ */
/* Create — inserts the task + its steps, audits the start.            */
/* ------------------------------------------------------------------ */

async function createAgentTask({ clinic, actor, message }) {
  const intent = parseIntent(message);
  const { rows } = await query(
    `INSERT INTO agent_tasks (clinic_id, user_id, kind, title, input, status)
     VALUES ($1, $2, $3, $4, $5, 'queued') RETURNING *`,
    [clinic.id, actor ? actor.id : null, intent.kind, intent.title, JSON.stringify({ message, params: intent.params })]
  );
  const task = rows[0];
  const steps = [];
  for (const name of STEP_PLANS[intent.kind] || STEP_PLANS.unknown) {
    const { rows: srows } = await query(
      "INSERT INTO agent_task_steps (task_id, name, status) VALUES ($1, $2, 'pending') RETURNING *",
      [task.id, name]
    );
    steps.push(srows[0]);
  }
  await audit(query, {
    actor, clinicId: clinic.id, entity: 'agent_task', entityId: task.id,
    action: 'task-started',
    detail: { kind: intent.kind, title: intent.title, message_preview: String(message).slice(0, 200) },
  });
  return { task: publicTask(task, steps), intent };
}

/* ------------------------------------------------------------------ */
/* Reads — list (newest first) and one task with its steps.            */
/* ------------------------------------------------------------------ */

async function listTasks(clinicId, limit = 20) {
  const { rows } = await query(
    'SELECT * FROM agent_tasks WHERE clinic_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2',
    [clinicId, limit]
  );
  if (rows.length === 0) return [];
  // Pass 13.4 — NO N+1: the old code ran loadSteps() once per task
  // plus withDraftCheck() once per Done appeal task, so a list of N
  // tasks cost 1 + N (+N) sequential queries through the pool of 1 —
  // and the Agent tab polls this list every second while any task
  // runs. Now the steps for ALL tasks come back in one IN query and
  // the draft-existence check for ALL Done appeal tasks in one more.
  // Three queries total, however many tasks the clinic has.
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
  const stepsByTask = new Map(ids.map((id) => [id, []]));
  const { rows: stepRows } = await query(
    `SELECT * FROM agent_task_steps WHERE task_id IN (${placeholders}) ORDER BY id ASC`,
    ids
  );
  for (const s of stepRows) {
    if (stepsByTask.has(s.task_id)) stepsByTask.get(s.task_id).push(s);
  }
  const doneAppealDraftIds = rows
    .filter((r) => r.status === 'done' && r.kind === 'appeal-letter')
    .map((r) => {
      const res = fromJson(r.result, null);
      let id = res && res.data && res.data.draftId;
      // Pass 13.4, issue 6 — legacy tasks record the draft only in
      // the result TEXT ("Appeal draft #1 is ready…"), with no
      // result.data.draftId. Resolve those the same way the
      // single-task withDraftCheck does, or the batch existence
      // query below would never include their draft id and the
      // list would show a stale Done as if the draft existed.
      if (!Number.isInteger(id) || id <= 0) {
        id = draftIdsFromResultText(res)[0] || null;
      }
      return id;
    })
    .filter((id) => Number.isInteger(id) && id > 0);
  let existingDraftIds = new Set();
  if (doneAppealDraftIds.length > 0) {
    const ph = doneAppealDraftIds.map((_, i) => `$${i + 1}`).join(', ');
    const { rows: draftRows } = await query(
      `SELECT id FROM appeal_drafts WHERE id IN (${ph})`,
      doneAppealDraftIds
    );
    existingDraftIds = new Set(draftRows.map((d) => d.id));
  }
  const out = [];
  for (const row of rows) {
    out.push(withDraftCheckFromSet(publicTask(row, stepsByTask.get(row.id) || []), row, existingDraftIds));
  }
  return out;
}

/**
 * withDraftCheck without its own query — the caller already fetched
 * every draft id in one batch (see listTasks). The single-task path
 * (getTaskWithSteps) keeps the one-lookup withDraftCheck below.
 * The draft is resolved exactly like withDraftCheck: structured
 * result.data.draftId first, else the "draft #N" reference parsed
 * from the result text (Pass 13.4, issue 6 — legacy tasks).
 */
function withDraftCheckFromSet(pub, row, existingDraftIds) {
  if (!pub || row.status !== 'done' || row.kind !== 'appeal-letter') return pub;
  let draftId = pub.result && pub.result.data && pub.result.data.draftId;
  if (!Number.isInteger(draftId) || draftId <= 0) {
    draftId = draftIdsFromResultText(pub.result)[0] || null;
  }
  if (!draftId) return pub;
  if (!existingDraftIds.has(draftId)) {
    pub.draftMissing = true;
    pub.draftMissingNote = DRAFT_MISSING_NOTE;
  }
  return pub;
}

async function getTaskWithSteps(taskId, clinicId) {
  const task = await loadTask(taskId);
  if (!task || task.clinic_id !== clinicId) return null;
  return withDraftCheck(publicTask(task, await loadSteps(taskId)), task);
}

/**
 * Pass 13.3, issue 4 — stale-Done guard. A Done appeal task whose
 * draft is gone (deleted with the sample data, or deleted on its own
 * from Appeals) is flagged draftMissing with a plain note, on both
 * the list and the detail read, so the panel can say so instead of
 * presenting a Done as if the draft exists. Only Done appeal tasks
 * that actually recorded a draftId are checked — one cheap lookup
 * each; every other kind is returned untouched.
 *
 * Pass 13.4, issue 6 — the draft reference is resolved two ways.
 * Current tasks record it structured (result.data.draftId). Older
 * tasks recorded it only in the result TEXT — "Appeal draft #1 is
 * ready for denial CO-97 on claim #16 (A.B.)" — with no
 * result.data.draftId, so the 13.3 structured check sailed straight
 * past them and the panel showed a stale Done as if the draft
 * existed. The text reference is parsed as the fallback. A task
 * with no draft reference at all (structured or text) is untouched:
 * it never made a draft, so there is nothing missing to flag.
 * (The referenced CLAIM is deliberately not checked: a draft that
 * exists always has its denial and claim behind it — deleting a
 * claim with a denial is refused 409 — so the draft check already
 * covers the observed stale state.)
 */
function draftIdsFromResultText(result) {
  const texts = [];
  if (typeof result === 'string') texts.push(result);
  else if (result && typeof result === 'object') {
    if (typeof result.summary === 'string') texts.push(result.summary);
    if (Array.isArray(result.did)) for (const d of result.did) if (typeof d === 'string') texts.push(d);
  }
  const ids = [];
  for (const t of texts) {
    for (const m of t.matchAll(/(?:draft|appeal letter) #(\d+)/gi)) {
      const id = Number(m[1]);
      if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

async function withDraftCheck(pub, row) {
  if (!pub || row.status !== 'done' || row.kind !== 'appeal-letter') return pub;
  let draftId = pub.result && pub.result.data && pub.result.data.draftId;
  if (!Number.isInteger(draftId) || draftId <= 0) {
    draftId = draftIdsFromResultText(pub.result)[0] || null;
  }
  if (!draftId) return pub;
  const { rows } = await query('SELECT id FROM appeal_drafts WHERE id = $1', [draftId]);
  if (rows.length === 0) {
    pub.draftMissing = true;
    pub.draftMissingNote = DRAFT_MISSING_NOTE;
  }
  return pub;
}

/* ------------------------------------------------------------------ */
/* Execution — one step at a time, idempotent, audited on completion.  */
/* ------------------------------------------------------------------ */

async function loadActor(userId) {
  if (!userId) return { id: null, name: 'Zenvy Agent', role: 'owner' };
  const { rows } = await query('SELECT id, name, email, role FROM users WHERE id = $1', [userId]);
  return rows[0] || { id: null, name: 'Zenvy Agent', role: 'owner' };
}

function money(n) {
  return `$${Number(n || 0).toFixed(2)}`;
}

/**
 * Run one named step for a task. `ctx` carries the task, clinic,
 * actor, parsed input and everything earlier steps found. Returns a
 * small detail object stored on the step (shown in the panel).
 * Throws on failure — the caller marks the step failed and the task
 * failed with the plain error message.
 */
async function runStep(ctx, stepName) {
  const { kind } = ctx.task;
  const input = ctx.input.params || {};

  // --- unknown: nothing to do, say so honestly -----------------------
  if (kind === 'unknown') {
    ctx.result = {
      summary: `I didn't understand "${ctx.input.message}". I didn't do anything — here's what I can do instead.`,
      checked: [`Your message: "${ctx.input.message}"`],
      did: [],
      needsOwnerDecision: ['Pick one of the things below and tell me in plain words — for example "appeal this denial" or "prepare my weekly report".'],
      capabilities: CAPABILITIES,
      approvalNote: null,
    };
    return { understood: false, capabilities: CAPABILITIES };
  }

  // --- appeal-letter --------------------------------------------------
  if (kind === 'appeal-letter') {
    if (stepName === 'Find the denial') {
      let denial = null;
      if (input.denialId) {
        const { rows } = await query(
          `SELECT d.*, c.date_of_service, c.cpt_code, c.billed_amount, c.paid_amount,
                  p.initials AS patient_initials, p.payer AS patient_payer
             FROM denials d JOIN claims c ON c.id = d.claim_id
             JOIN patients p ON p.id = d.patient_id
            WHERE d.id = $1 AND d.clinic_id = $2`,
          [input.denialId, ctx.clinic.id]
        );
        denial = rows[0] || null;
        if (!denial) throw new Error(`Denial #${input.denialId} was not found in this clinic.`);
      } else {
        const { rows } = await query(
          `SELECT d.*, c.date_of_service, c.cpt_code, c.billed_amount, c.paid_amount,
                  p.initials AS patient_initials, p.payer AS patient_payer
             FROM denials d JOIN claims c ON c.id = d.claim_id
             JOIN patients p ON p.id = d.patient_id
            WHERE d.clinic_id = $1 AND d.status = 'open'
            ORDER BY d.appeal_deadline ASC, d.created_at DESC LIMIT 1`,
          [ctx.clinic.id]
        );
        denial = rows[0] || null;
        if (!denial) throw new Error('There is no open denial to appeal in this clinic right now.');
      }
      if (denial.status === 'written-off') throw new Error('This denial was written off — it cannot be appealed.');
      ctx.denial = denial;
      return {
        denialId: denial.id, claimId: denial.claim_id, denialCode: denial.denial_code,
        patientInitials: denial.patient_initials, balance: Number(denial.billed_amount) - Number(denial.paid_amount),
      };
    }
    if (stepName === 'Draft the appeal letter') {
      // Idempotent: a draft this task (or an earlier run) already made
      // for this denial is reused, never created twice.
      const { rows: existing } = await query(
        "SELECT * FROM appeal_drafts WHERE denial_id = $1 AND status = 'draft' ORDER BY id DESC LIMIT 1",
        [ctx.denial.id]
      );
      let made;
      if (existing.length > 0) {
        made = { draft: existing[0], template: existing[0].template, templateLabel: existing[0].template, approvalNote: 'Draft prepared — review it in Appeals, mark it ready, then file it. Nothing was sent to the payer.' };
      } else {
        // runAction returns { result, needsOwnerApproval, approvalNote }.
        const done = await runAction('appeal-letter', { denialId: ctx.denial.id }, ctx.clinic, ctx.actor);
        made = {
          draft: done.result.draft,
          template: done.result.template,
          templateLabel: done.result.templateLabel,
          approvalNote: done.approvalNote,
        };
      }
      ctx.appeal = made;
      ctx.approvalNote = made.approvalNote;
      return { draftId: made.draft.id, template: made.template, draftStatus: made.draft.status };
    }
    if (stepName === 'Prepare the completion report') {
      const d = ctx.denial;
      const draft = ctx.appeal.draft;
      ctx.result = {
        summary: `Appeal draft #${draft.id} is ready for denial ${d.denial_code || ''} on claim #${d.claim_id} (${d.patient_initials}) — ${money(Number(d.billed_amount) - Number(d.paid_amount))} at stake. The denial is still open and nothing was sent to the payer.`,
        checked: [
          `Denial ${d.denial_code || ''} on claim #${d.claim_id} (${d.patient_initials}), date of service ${String(d.date_of_service).slice(0, 10)}`,
          `Billed ${money(d.billed_amount)}, paid ${money(d.paid_amount)} — ${money(Number(d.billed_amount) - Number(d.paid_amount))} still owed`,
        ],
        did: [`Drafted appeal letter #${draft.id} using the ${ctx.appeal.templateLabel || ctx.appeal.template || 'standard'} template`],
        needsOwnerDecision: ['Review the draft in Appeals, mark it ready, then file it with the payer.'],
        approvalNote: ctx.approvalNote,
        data: { draftId: draft.id, denialId: d.id, claimId: d.claim_id, template: ctx.appeal.template },
      };
      return { summary: ctx.result.summary };
    }
  }

  // --- batch-eligibility ----------------------------------------------
  if (kind === 'batch-eligibility') {
    if (stepName === 'Find active patients') {
      const { rows } = await query(
        "SELECT id, initials FROM patients WHERE clinic_id = $1 AND status = 'active' ORDER BY id ASC",
        [ctx.clinic.id]
      );
      if (rows.length === 0) throw new Error('There are no active patients to check in this clinic right now.');
      ctx.patients = rows;
      return { activePatients: rows.length };
    }
    if (stepName === 'Create pending eligibility checks') {
      const made = await runAction('batch-eligibility', { patientIds: ctx.patients.map((p) => p.id) }, ctx.clinic, ctx.actor);
      ctx.eligibility = made;
      ctx.approvalNote = made.approvalNote;
      return { created: made.result.summary.created, skipped: made.result.summary.skipped };
    }
    if (stepName === 'Prepare the completion report') {
      const s = ctx.eligibility.result.summary;
      ctx.result = {
        summary: `Eligibility checks are ready: ${s.created} new pending verification${s.created === 1 ? '' : 's'} created${s.skipped ? `, ${s.skipped} skipped (already pending)` : ''}. No patient was checked with a payer yet.`,
        checked: [`${ctx.patients.length} active patient${ctx.patients.length === 1 ? '' : 's'} in this clinic`],
        did: [`Created ${s.created} pending verification${s.created === 1 ? '' : 's'}${s.skipped ? `, skipped ${s.skipped} already-pending` : ''}`],
        needsOwnerDecision: ['Work through the pending list and record each payer’s answer — the checks themselves do not contact any payer.'],
        approvalNote: ctx.approvalNote,
        data: { created: s.created, skipped: s.skipped },
      };
      return { summary: ctx.result.summary };
    }
  }

  // --- weekly-report ----------------------------------------------------
  if (kind === 'weekly-report') {
    if (stepName === 'Gather the week’s numbers') {
      const made = await runAction('weekly-report', {}, ctx.clinic, ctx.actor);
      ctx.weekly = made;
      ctx.approvalNote = made.approvalNote;
      const w = made.result.report.week;
      const t = made.result.report.totals;
      return { claimsCreated: w.claimsCreated, recovered: w.recovered, openAr: t.openAr, openDenials: t.openDenials };
    }
    if (stepName === 'Prepare the completion report') {
      const w = ctx.weekly.result.report.week;
      const t = ctx.weekly.result.report.totals;
      ctx.result = {
        summary: `Your weekly report is ready: ${w.claimsCreated} claim${w.claimsCreated === 1 ? '' : 's'} created and ${money(w.recovered)} recovered in the last 7 days. Open AR is ${money(t.openAr)} with ${t.openDenials} open denial${t.openDenials === 1 ? '' : 's'}. No email was sent.`,
        checked: [
          `${w.claimsCreated} claims created in the last 7 days`,
          `${money(w.recovered)} recovered in the last 7 days`,
          `Open AR ${money(t.openAr)} across ${t.openArClaims || 0} claims, ${t.openDenials} open denials`,
        ],
        did: ['Built the weekly report from the clinic’s real numbers', `Prepared a digest preview (${(ctx.weekly.result.digestItems || []).length} items)`],
        needsOwnerDecision: ['Review the report, then send the digest from Alerts when you approve it.'],
        approvalNote: ctx.approvalNote,
        data: { week: w, totals: t, digestSubject: ctx.weekly.result.digestSubject, digestPreview: ctx.weekly.result.digestPreview },
      };
      return { summary: ctx.result.summary };
    }
  }

  // --- scrub-claims -------------------------------------------------------
  if (kind === 'scrub-claims') {
    if (stepName === 'Find draft and ready claims') {
      let rows;
      if (input.claimIds && input.claimIds.length > 0) {
        rows = [];
        for (const id of input.claimIds) {
          const { rows: found } = await query(
            "SELECT * FROM claims WHERE id = $1 AND clinic_id = $2 AND status IN ('draft', 'ready')",
            [id, ctx.clinic.id]
          );
          if (found.length === 0) throw new Error(`Claim #${id} was not found as a draft or ready claim in this clinic.`);
          rows.push(found[0]);
        }
      } else {
        ({ rows } = await query(
          "SELECT * FROM claims WHERE clinic_id = $1 AND status IN ('draft', 'ready') ORDER BY date_of_service ASC",
          [ctx.clinic.id]
        ));
      }
      if (rows.length === 0) throw new Error('There are no draft or ready claims to scrub in this clinic right now.');
      ctx.scrubClaimIds = rows.map((r) => r.id);
      return { claimsToScrub: rows.length };
    }
    if (stepName === 'Scrub each claim') {
      const made = await runAction('scrub-claims', { claimIds: ctx.scrubClaimIds }, ctx.clinic, ctx.actor);
      ctx.scrub = made;
      ctx.approvalNote = made.approvalNote;
      return { checked: made.result.checked, passed: made.result.passed, failed: made.result.failed, markedReady: made.result.markedReady };
    }
    if (stepName === 'Prepare the completion report') {
      const r = ctx.scrub.result;
      const failed = (r.claims || []).filter((c) => !c.passed);
      ctx.result = {
        summary: `Scrub finished: ${r.checked} claim${r.checked === 1 ? '' : 's'} checked — ${r.passed} passed, ${r.failed} need${r.failed === 1 ? 's' : ''} fixes${r.markedReady ? `, ${r.markedReady} moved draft → ready` : ''}. No billed fact was changed.`,
        checked: [`${r.checked} draft/ready claim${r.checked === 1 ? '' : 's'}`],
        did: [
          `Scrubbed ${r.checked} claim${r.checked === 1 ? '' : 's'} (${r.passed} passed)`,
          ...(r.markedReady ? [`Moved ${r.markedReady} passing draft${r.markedReady === 1 ? '' : 's'} to ready`] : []),
        ],
        needsOwnerDecision: failed.length
          ? failed.map((c) => `Fix claim #${c.claimId} (${c.patientInitials || ''}): ${c.errors.map((e) => e.message).join('; ')}`)
          : ['All scrubbed claims passed — review them before you submit anything.'],
        approvalNote: ctx.approvalNote,
        data: { checked: r.checked, passed: r.passed, failed: r.failed, markedReady: r.markedReady, claims: r.claims },
      };
      return { summary: ctx.result.summary };
    }
  }

  // --- ar-follow-up ---------------------------------------------------------
  if (kind === 'ar-follow-up') {
    if (stepName === 'Gather open AR') {
      const made = await runAction('ar-follow-up', {}, ctx.clinic, ctx.actor);
      ctx.ar = made;
      ctx.approvalNote = made.approvalNote;
      return { openAr: made.result.totalOpenAr, prioritized: (made.result.prioritized || []).length, oldestFirst: made.result.oldestFirst };
    }
    if (stepName === 'Draft the follow-up') {
      const oldest = ctx.ar.result.prioritized && ctx.ar.result.prioritized[0];
      if (!oldest) throw new Error('There is no open AR to follow up in this clinic right now.');
      ctx.result = {
        summary: `AR follow-up is ready: open AR is ${money(ctx.ar.result.totalOpenAr)}, oldest first is claim #${oldest.claimId} (${oldest.patientInitials}) — ${money(oldest.balance)}, ${oldest.ageDays} days old. No payer was contacted.`,
        checked: [
          `Open AR ${money(ctx.ar.result.totalOpenAr)} across ${(ctx.ar.result.prioritized || []).length} prioritised claim${(ctx.ar.result.prioritized || []).length === 1 ? '' : 's'}`,
          `Oldest: claim #${oldest.claimId}, ${money(oldest.balance)}, ${oldest.ageDays} days old`,
        ],
        did: [`Drafted a follow-up script and email for claim #${oldest.claimId}`],
        needsOwnerDecision: ['Review the draft, then call or email the payer yourself — nothing was sent.'],
        approvalNote: ctx.approvalNote,
        data: { prioritized: ctx.ar.result.prioritized, oldestFirst: ctx.ar.result.oldestFirst, totalOpenAr: ctx.ar.result.totalOpenAr, draft: ctx.ar.result.draft },
      };
      return { oldestFirst: oldest.claimId, draftReady: Boolean(ctx.ar.result.draft) };
    }
    if (stepName === 'Prepare the completion report') {
      return { summary: ctx.result.summary };
    }
  }

  // --- prepare-call ---------------------------------------------------------
  // A phone SCRIPT only — the agent never dials. "Nothing to call
  // about" is a successful completion, not a failure.
  if (kind === 'prepare-call') {
    if (stepName === 'Find what to call about') {
      const facts = await gatherClinicFacts(ctx.clinic.id);
      ctx.callFacts = facts;
      const s = buildCallScript(facts, 'en');
      return { available: s.available, kind: s.kind || null, claimId: s.claimId || null };
    }
    if (stepName === 'Write the phone script') {
      const made = await runAction('prepare-call', {}, ctx.clinic, ctx.actor);
      ctx.call = made;
      ctx.approvalNote = made.approvalNote;
      return { available: made.result.script.available, kind: made.result.script.kind || null };
    }
    if (stepName === 'Prepare the completion report') {
      const s = ctx.call.result.script;
      ctx.result = s.available
        ? {
          summary: `Call script ready: ${s.title}. ${s.phoneNote}`,
          checked: [
            s.kind === 'denial' ? `Denial ${s.denialCode || ''} on claim #${s.claimId} — ${money(s.amount)} held` : s.kind === 'ar' ? `Oldest AR: claim #${s.claimId} — ${money(s.amount)} outstanding` : `Authorization ${s.title}`,
            'No payer phone number is stored in the clinic — the script says to use the number on the member’s card or the payer portal.',
          ],
          did: ['Wrote the phone script — what to ask for, exactly what to say, and what to write down'],
          needsOwnerDecision: ['You make the call yourself — the agent cannot phone anyone.', ...(s.checklist || []).slice(0, 2)],
          approvalNote: ctx.approvalNote,
          data: { script: s },
        }
        : {
          summary: 'There is nothing to call about right now — no open denials, no unpaid claims, and no authorizations expiring soon.',
          checked: ['No open denials', 'No unpaid claims', 'No authorizations expiring soon'],
          did: ['Checked denials, AR and authorizations for something to call about'],
          needsOwnerDecision: [],
          approvalNote: ctx.approvalNote,
          data: { script: s },
        };
      return { summary: ctx.result.summary };
    }
  }

  // --- auth-renewals ----------------------------------------------------------
  if (kind === 'auth-renewals') {
    if (stepName === 'Find expiring authorizations') {
      const made = await runAction('auth-renewals', {}, ctx.clinic, ctx.actor);
      ctx.auths = made;
      ctx.approvalNote = made.approvalNote;
      return { expiring: made.result.expiring };
    }
    if (stepName === 'Prepare the completion report') {
      const r = ctx.auths.result;
      ctx.result = {
        summary: r.expiring > 0
          ? `${r.expiring} authorization${r.expiring === 1 ? '' : 's'} expire${r.expiring === 1 ? 's' : ''} within 30 days — renewal checklists are ready for each one. No authorization was changed.`
          : 'No authorizations expire within 30 days — nothing to renew.',
        checked: [`${r.expiring} authorization${r.expiring === 1 ? '' : 's'} expiring within 30 days`],
        did: r.checklists.map((c) => `Renewal checklist for ${c.authNumber} (${c.patientInitials}) — ends ${c.endDate}, ${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'} left`),
        needsOwnerDecision: r.expiring > 0
          ? ['Work through each checklist and update the authorization in the platform when the payer confirms the renewal.']
          : [],
        approvalNote: ctx.approvalNote,
        data: { expiring: r.expiring, checklists: r.checklists },
      };
      return { summary: ctx.result.summary };
    }
  }

  // --- brief --------------------------------------------------------------------
  if (kind === 'brief') {
    if (stepName === 'Gather the clinic’s numbers') {
      const facts = await gatherClinicFacts(ctx.clinic.id);
      ctx.facts = facts;
      return { openDenials: facts.openDenials, openAr: facts.openAr, expiringAuths: facts.expiringAuths.length };
    }
    if (stepName === 'Write the brief') {
      const brief = buildBrief(ctx.facts, 'en');
      ctx.result = {
        summary: brief.headline,
        checked: [
          `${ctx.facts.openDenials} open denial${ctx.facts.openDenials === 1 ? '' : 's'} (${money(ctx.facts.deniedBalance)})`,
          `Open AR ${money(ctx.facts.openAr)} across ${ctx.facts.openArClaims} claim${ctx.facts.openArClaims === 1 ? '' : 's'}`,
          `${ctx.facts.expiringAuths.length} authorization${ctx.facts.expiringAuths.length === 1 ? '' : 's'} expiring within 30 days`,
          `${money(ctx.facts.recoveredThisMonth)} recovered so far this month`,
        ],
        did: ['Pulled the clinic’s real numbers — denials, AR, authorizations and recoveries'],
        needsOwnerDecision: (brief.actions || []).map((a) => a.text),
        approvalNote: null,
        data: { brief },
      };
      return { summary: brief.headline };
    }
  }

  throw new Error(`Unknown task kind "${kind}".`);
}

/**
 * Execute a task to completion: queued → running → done/failed, one
 * step at a time, skipping steps already 'done' (so a resume never
 * repeats finished work). Audits completion. Never throws — a
 * fire-and-forget caller must not crash the request that started it.
 */
async function executeTask(taskId) {
  if (runningTasks.has(taskId)) return null;
  runningTasks.add(taskId);
  let task = null;
  try {
    task = await loadTask(taskId);
    if (!task) return null;
    if (task.status === 'done' || task.status === 'failed') return task;
    await query("UPDATE agent_tasks SET status = 'running', updated_at = now() WHERE id = $1", [taskId]);
    const { rows: clinicRows } = await query('SELECT * FROM clinics WHERE id = $1', [task.clinic_id]);
    if (clinicRows.length === 0) throw new Error('The clinic for this task no longer exists.');
    const clinic = clinicRows[0];
    const actor = await loadActor(task.user_id);
    const ctx = {
      task,
      clinic,
      actor,
      input: fromJson(task.input, {}),
      result: null,
      approvalNote: null,
    };
    const steps = await loadSteps(taskId);
    for (const step of steps) {
      if (step.status === 'done') continue;
      await setStepStatus(step.id, 'running');
      await touchTask(taskId);
      try {
        const detail = await runStep(ctx, step.name);
        await setStepStatus(step.id, 'done', detail);
      } catch (stepErr) {
        await setStepStatus(step.id, 'failed', { error: stepErr.message });
        throw stepErr;
      }
      await touchTask(taskId);
    }
    const result = ctx.result || {
      summary: 'Done.',
      checked: [],
      did: [],
      needsOwnerDecision: [],
      approvalNote: ctx.approvalNote || null,
    };
    await query(
      "UPDATE agent_tasks SET status = 'done', result = $1, updated_at = now() WHERE id = $2",
      [JSON.stringify(result), taskId]
    );
    await audit(query, {
      actor, clinicId: clinic.id, entity: 'agent_task', entityId: taskId,
      action: 'task-completed',
      detail: { kind: task.kind, title: task.title, status: 'done', summary: result.summary },
    });
    return await loadTask(taskId);
  } catch (err) {
    try {
      await query(
        "UPDATE agent_tasks SET status = 'failed', error = $1, updated_at = now() WHERE id = $2",
        [err && err.message ? err.message : 'Task failed.', taskId]
      );
      if (task) {
        const { rows: clinicRows } = await query('SELECT * FROM clinics WHERE id = $1', [task.clinic_id]);
        const actor = await loadActor(task.user_id);
        await audit(query, {
          actor, clinicId: task.clinic_id, entity: 'agent_task', entityId: taskId,
          action: 'task-completed',
          detail: { kind: task.kind, title: task.title, status: 'failed', error: err && err.message ? err.message : 'Task failed.' },
        }).catch(() => {});
      }
    } catch { /* the task row is already failed — never throw from here */ }
    return null;
  } finally {
    runningTasks.delete(taskId);
  }
}

/** Fire-and-forget: start execution without blocking the 202 response. */
function runTaskInBackground(taskId) {
  executeTask(taskId).catch(() => {});
  return true;
}

/**
 * Resume check, used by the status endpoint: a 'queued'/'running'
 * task whose updated_at is older than STALE_MS was abandoned by a
 * frozen instance — kick execution off again from the first step
 * that is not 'done'. Returns true when a resume was started.
 */
function maybeResumeTask(task) {
  if (!task) return false;
  if (task.status !== 'queued' && task.status !== 'running') return false;
  if (runningTasks.has(task.id)) return false;
  // The public task shape carries camelCase updatedAt; accept the raw
  // DB shape (updated_at) too.
  const updated = new Date(task.updatedAt || task.updated_at).getTime();
  if (Number.isNaN(updated)) return false;
  if (Date.now() - updated < STALE_MS) return false;
  runTaskInBackground(task.id);
  return true;
}

module.exports = {
  STALE_MS,
  DRAFT_MISSING_NOTE,
  CAPABILITIES,
  STEP_PLANS,
  parseIntent,
  draftIdsFromResultText,
  createAgentTask,
  listTasks,
  getTaskWithSteps,
  executeTask,
  runTaskInBackground,
  maybeResumeTask,
  publicTask,
};
