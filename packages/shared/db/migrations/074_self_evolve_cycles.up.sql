-- One row per self-evolve cycle of a capability. The partial unique index
-- makes "one running cycle per capability" an invariant of the database,
-- so two triggers racing (a manual run and the regression monitor) cannot
-- both start one.
CREATE TABLE IF NOT EXISTS self_evolve_cycles (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'regression', 'schedule')),
  status TEXT NOT NULL CHECK (status IN ('running', 'healthy', 'proposed', 'no_improvement', 'failed')),
  release_id TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  baseline_score REAL,
  candidate_score REAL,
  candidate_hash TEXT,
  proposal_id TEXT,
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_self_evolve_cycles_one_running
  ON self_evolve_cycles (capability_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_self_evolve_cycles_capability_time
  ON self_evolve_cycles (org_id, capability_id, started_at);
