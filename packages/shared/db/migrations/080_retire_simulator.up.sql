-- 080_retire_simulator.up.sql
-- The credential-free 'simulated' provider and its 'promptsheon-simulator'
-- model are gone: every provider is now a real, billed API.
--
-- Stored LLM settings that still name the simulator are tombstoned, so the
-- installation reads as having no provider configured and onboarding asks
-- for a real one. A tombstone (rather than a delete) keeps the CRDT history
-- of system_config intact for replicas merging later writes.
--
-- Mutation proposals authored by the simulator are reattributed to
-- 'system', the author type the goal evolver records for its proposals,
-- and the author_type CHECK no longer admits 'simulator'. SQLite cannot
-- alter a CHECK constraint in place, so the table is rebuilt with its
-- indexes and trigger; releases.promotion_proposal_id keeps referencing it
-- by name.

UPDATE system_config
   SET value = 'null',
       tombstone = 1,
       write_ts = write_ts + 1,
       updated_by = 'migration-080',
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE tombstone = 0
   AND ((key = 'llm.provider' AND value = '"simulated"')
     OR (key = 'llm.model' AND value = '"promptsheon-simulator"'));

PRAGMA foreign_keys = OFF;

CREATE TABLE mutation_proposals_080 AS SELECT * FROM mutation_proposals;

DROP TRIGGER mutation_proposals_updated_at;
DROP TABLE mutation_proposals;

CREATE TABLE mutation_proposals (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    candidate_hash TEXT,
    mutation_kind TEXT NOT NULL CHECK (mutation_kind IN ('prompt', 'guardrail', 'model', 'routing', 'context', 'tool', 'permission', 'execution', 'memory', 'budget')),
    changes_json TEXT NOT NULL,
    rationale TEXT NOT NULL,
    expected_outcome TEXT NOT NULL,
    author_type TEXT NOT NULL CHECK (author_type IN ('human', 'system')),
    author_id TEXT NOT NULL,
    risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high', 'critical')),
    confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'validated', 'approved', 'rejected', 'abandoned')),
    evaluation_run_id TEXT,
    decision_reason TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    promoted_release_id TEXT,
    promoted_at TEXT,
    baseline_score REAL,
    candidate_score REAL,
    evaluation_status TEXT NOT NULL DEFAULT 'pending' CHECK (evaluation_status IN ('pending', 'passed', 'failed')),
    UNIQUE (organization_id, source_hash, changes_json)
);

-- 'local-simulator' was the goal evolver's author id under the simulator.
INSERT INTO mutation_proposals (
    id, organization_id, source_hash, candidate_hash, mutation_kind, changes_json, rationale,
    expected_outcome, author_type, author_id, risk, confidence, status, evaluation_run_id,
    decision_reason, reviewed_by, reviewed_at, created_at, updated_at, promoted_release_id,
    promoted_at, baseline_score, candidate_score, evaluation_status)
  SELECT id, organization_id, source_hash, candidate_hash, mutation_kind, changes_json, rationale,
         expected_outcome,
         CASE WHEN author_type = 'simulator' THEN 'system' ELSE author_type END,
         CASE WHEN author_type = 'simulator' AND author_id = 'local-simulator' THEN 'goal-evolver' ELSE author_id END,
         risk, confidence, status, evaluation_run_id,
         decision_reason, reviewed_by, reviewed_at, created_at, updated_at, promoted_release_id,
         promoted_at, baseline_score, candidate_score, evaluation_status
    FROM mutation_proposals_080;

DROP TABLE mutation_proposals_080;

CREATE INDEX idx_mutation_proposals_org_status
    ON mutation_proposals(organization_id, status, created_at DESC);
CREATE INDEX idx_mutation_proposals_source
    ON mutation_proposals(organization_id, source_hash, created_at DESC);
CREATE INDEX idx_mutation_proposals_promoted_release
    ON mutation_proposals(promoted_release_id);

CREATE TRIGGER mutation_proposals_updated_at
AFTER UPDATE OF status, candidate_hash, evaluation_run_id, decision_reason, reviewed_by, reviewed_at
ON mutation_proposals
BEGIN
    UPDATE mutation_proposals SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

PRAGMA foreign_keys = ON;
