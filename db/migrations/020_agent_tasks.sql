-- 020_agent_tasks.sql — Pass 12 (Zenvy Agent task-run model).
--
-- DB-backed background tasks: the owner gives the agent a job in plain
-- words ("appeal this denial", "prepare my weekly report") and the
-- agent breaks it into steps, works through them, and reports back.
-- The app runs on serverless, where a function instance can freeze
-- mid-task — so tasks live in the database, not in memory. Starting a
-- task returns immediately; the server works the steps asynchronously,
-- and a later status poll resumes a task whose updated_at went stale
-- (see src/agent-tasks.js). Steps are quick and idempotent, so a
-- resumed task never repeats a side effect (e.g. an appeal draft is
-- reused, never created twice).
--
-- Guardrails: a task only ever PREPARES work through the existing
-- orchestrator (src/agent.js runAction) — no payer submissions, no
-- payments, no deletes. Every task start + completion is audited
-- (entity 'agent_task'). pg-mem compatible (plain DDL).

CREATE TABLE IF NOT EXISTS agent_tasks (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  input JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'waiting-approval', 'done', 'failed')),
  result JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_clinic ON agent_tasks(clinic_id);

CREATE TABLE IF NOT EXISTS agent_task_steps (
  id SERIAL PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agent_task_steps_task ON agent_task_steps(task_id);
