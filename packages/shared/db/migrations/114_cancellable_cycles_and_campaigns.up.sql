-- Self-evolve cycles and red-team campaigns can be cancelled from any server
-- sharing the database. A cancel is written to the row; the server running
-- the work reads it between steps and ends the row itself, with what the
-- work spent.
--
-- Self-evolve cycles also record the member who started one (null for a
-- cycle the platform started), who may cancel it as an admin may, and end
-- 'cancelled'. SQLite cannot alter a CHECK constraint, so the table is
-- rebuilt with every row and index kept.

PRAGMA foreign_keys = OFF;

CREATE TABLE self_evolve_cycles_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'regression', 'schedule', 'observer')),
  status TEXT NOT NULL CHECK (status IN ('running', 'healthy', 'proposed', 'no_improvement', 'failed', 'cancelled')),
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
  heartbeat_at INTEGER,
  -- The member who started the cycle; null when the platform started it.
  started_by TEXT,
  -- Who asked to cancel the running cycle, and when (epoch ms); the server running it ends it.
  cancel_requested_by TEXT,
  cancel_requested_at INTEGER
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

-- Who asked to cancel a running campaign, and when; the server running it ends it.
ALTER TABLE red_team_campaigns ADD COLUMN cancel_requested_by TEXT;
ALTER TABLE red_team_campaigns ADD COLUMN cancel_requested_at TEXT;

-- When the server running a campaign last said it still was. A server starting up marks
-- interrupted only campaigns whose beat went stale, not those another live server runs.
ALTER TABLE red_team_campaigns ADD COLUMN heartbeat_at TEXT;
