-- 087_goal_evolution_jobs.up.sql
-- Goal evolution (POST /api/manifests/:hash/evolve) ran inside the HTTP
-- request: a request that timed out lost its result, and a crash left
-- nothing to show for the run. It now runs as a durable job of a third kind:
--   goal-evolution  an evolution of one manifest of the organization, with
--                   its options (manifest hash, iterations, cooldown, budget)
--                   in goal_evolution_json.
-- exclusive_key names work that must not run twice at once; the partial
-- unique index admits one unfinished job per organization and key, across
-- every server process. An evolution's key is its manifest hash.

PRAGMA foreign_keys = OFF;

CREATE TABLE execution_jobs_087 AS SELECT * FROM execution_jobs;

DROP TABLE execution_jobs;

CREATE TABLE execution_jobs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'agent-specification' CHECK (kind IN ('agent-specification', 'manifest-run', 'goal-evolution')),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_hash TEXT,
  manifest_run_json TEXT,
  goal_evolution_json TEXT,
  exclusive_key TEXT,
  input_hash TEXT NOT NULL,
  input_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed')),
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
      AND manifest_run_json IS NULL AND goal_evolution_json IS NULL)
    OR (kind = 'manifest-run' AND workspace_id IS NULL AND agent_hash IS NULL
      AND manifest_run_json IS NOT NULL AND goal_evolution_json IS NULL)
    OR (kind = 'goal-evolution' AND workspace_id IS NULL AND agent_hash IS NULL
      AND manifest_run_json IS NULL AND goal_evolution_json IS NOT NULL)
  )
);

INSERT INTO execution_jobs (
  id, organization_id, kind, workspace_id, agent_hash, manifest_run_json, goal_evolution_json, exclusive_key,
  input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, lease_owner,
  lease_expires_at, result_json, error, created_at, started_at, completed_at, actor_id
)
SELECT
  id, organization_id, kind, workspace_id, agent_hash, manifest_run_json, NULL, NULL,
  input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, lease_owner,
  lease_expires_at, result_json, error, created_at, started_at, completed_at, actor_id
FROM execution_jobs_087;

DROP TABLE execution_jobs_087;

CREATE INDEX idx_execution_jobs_claim ON execution_jobs(state, available_at, created_at);
CREATE INDEX idx_execution_jobs_org_state ON execution_jobs(organization_id, state, created_at);
CREATE INDEX idx_execution_jobs_workspace ON execution_jobs(workspace_id, created_at DESC);
CREATE INDEX idx_execution_jobs_agent ON execution_jobs(organization_id, agent_hash, created_at DESC);
CREATE INDEX idx_execution_jobs_actor ON execution_jobs(organization_id, actor_id, created_at DESC);
CREATE INDEX idx_execution_jobs_state_created ON execution_jobs(state, created_at);
CREATE UNIQUE INDEX idx_execution_jobs_exclusive ON execution_jobs(organization_id, exclusive_key)
  WHERE exclusive_key IS NOT NULL AND state IN ('queued', 'running', 'partially-completed');

PRAGMA foreign_keys = ON;
