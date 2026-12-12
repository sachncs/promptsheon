-- 108_intent_outcome_jobs.up.sql
-- An intent outcome (POST /api/intents/:id/outcomes: the Steward runs the
-- agent built from a confirmed intent, verifies every criterion and non-goal
-- and revises, for up to about ten minutes) ran inside the HTTP request, so a
-- closed tab or a proxy timeout cancelled it and lost its result. It now runs
-- as a durable job of a fifth kind:
--   intent-outcome  one outcome of an intent of the organization, with the
--                   confirmed version and build it runs (intent, version,
--                   build, manifest hash) in intent_outcome_json and the
--                   task's inputs in input_json.
-- Its exclusive key (intent-outcome:<intent id>) keeps one outcome per intent
-- unfinished at a time across every server process, so a reopened page finds
-- the one under way through idx_execution_jobs_exclusive_latest.

PRAGMA foreign_keys = OFF;

CREATE TABLE execution_jobs_108 AS SELECT * FROM execution_jobs;

DROP TABLE execution_jobs;

CREATE TABLE execution_jobs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'agent-specification' CHECK (kind IN ('agent-specification', 'manifest-run', 'goal-evolution', 'architect', 'intent-outcome')),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_hash TEXT,
  manifest_run_json TEXT,
  goal_evolution_json TEXT,
  architect_json TEXT,
  intent_outcome_json TEXT,
  exclusive_key TEXT,
  input_hash TEXT NOT NULL,
  input_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1 AND max_attempts <= 10),
  available_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at TEXT,
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  actor_id TEXT,
  UNIQUE (organization_id, idempotency_key),
  CHECK (
    (kind = 'agent-specification' AND workspace_id IS NOT NULL AND agent_hash IS NOT NULL
      AND manifest_run_json IS NULL AND goal_evolution_json IS NULL AND architect_json IS NULL AND intent_outcome_json IS NULL)
    OR (kind = 'manifest-run' AND workspace_id IS NULL AND agent_hash IS NULL
      AND manifest_run_json IS NOT NULL AND goal_evolution_json IS NULL AND architect_json IS NULL AND intent_outcome_json IS NULL)
    OR (kind = 'goal-evolution' AND workspace_id IS NULL AND agent_hash IS NULL
      AND manifest_run_json IS NULL AND goal_evolution_json IS NOT NULL AND architect_json IS NULL AND intent_outcome_json IS NULL)
    OR (kind = 'architect' AND workspace_id IS NULL AND agent_hash IS NULL
      AND manifest_run_json IS NULL AND goal_evolution_json IS NULL AND architect_json IS NOT NULL AND intent_outcome_json IS NULL)
    OR (kind = 'intent-outcome' AND workspace_id IS NULL AND agent_hash IS NULL
      AND manifest_run_json IS NULL AND goal_evolution_json IS NULL AND architect_json IS NULL AND intent_outcome_json IS NOT NULL)
  )
);

INSERT INTO execution_jobs (
  id, organization_id, kind, workspace_id, agent_hash, manifest_run_json, goal_evolution_json, architect_json, intent_outcome_json, exclusive_key,
  input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, lease_owner,
  lease_expires_at, result_json, error, created_at, started_at, completed_at, actor_id
)
SELECT
  id, organization_id, kind, workspace_id, agent_hash, manifest_run_json, goal_evolution_json, architect_json, NULL, exclusive_key,
  input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, lease_owner,
  lease_expires_at, result_json, error, created_at, started_at, completed_at, actor_id
FROM execution_jobs_108;

DROP TABLE execution_jobs_108;

CREATE INDEX idx_execution_jobs_claim ON execution_jobs(state, available_at, created_at);
CREATE INDEX idx_execution_jobs_org_state ON execution_jobs(organization_id, state, created_at);
CREATE INDEX idx_execution_jobs_workspace ON execution_jobs(workspace_id, created_at DESC);
CREATE INDEX idx_execution_jobs_agent ON execution_jobs(organization_id, agent_hash, created_at DESC);
CREATE INDEX idx_execution_jobs_actor ON execution_jobs(organization_id, actor_id, created_at DESC);
CREATE INDEX idx_execution_jobs_state_created ON execution_jobs(state, created_at);
CREATE UNIQUE INDEX idx_execution_jobs_exclusive ON execution_jobs(organization_id, exclusive_key)
  WHERE exclusive_key IS NOT NULL AND state IN ('queued', 'running', 'paused', 'partially-completed');
CREATE INDEX idx_execution_jobs_exclusive_latest ON execution_jobs(organization_id, exclusive_key, created_at DESC)
  WHERE exclusive_key IS NOT NULL;

PRAGMA foreign_keys = ON;
