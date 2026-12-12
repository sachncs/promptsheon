-- The observer starts self-evolve cycles from failure modes it mined, so
-- 'observer' joins the allowed triggers. SQLite cannot alter a CHECK
-- constraint, so the table is rebuilt with every row and index kept.

PRAGMA foreign_keys = OFF;

CREATE TABLE self_evolve_cycles_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'regression', 'schedule', 'observer')),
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
  finished_at INTEGER,
  heartbeat_at INTEGER
);

INSERT INTO self_evolve_cycles_new (
  id, org_id, capability_id, trigger, status, release_id, source_hash, baseline_score, candidate_score,
  candidate_hash, proposal_id, cost_usd, error, started_at, finished_at, heartbeat_at
)
SELECT
  id, org_id, capability_id, trigger, status, release_id, source_hash, baseline_score, candidate_score,
  candidate_hash, proposal_id, cost_usd, error, started_at, finished_at, heartbeat_at
FROM self_evolve_cycles;

DROP TABLE self_evolve_cycles;
ALTER TABLE self_evolve_cycles_new RENAME TO self_evolve_cycles;

CREATE UNIQUE INDEX IF NOT EXISTS idx_self_evolve_cycles_one_running
  ON self_evolve_cycles (capability_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_self_evolve_cycles_capability_time
  ON self_evolve_cycles (org_id, capability_id, started_at);

PRAGMA foreign_keys = ON;
