-- 089_tool_call_intents.up.sql
-- A tool call was journaled only after the tool returned. A crash between a
-- tool's side effect and that write left no trace of the call, so a resumed
-- run repeated it unknowingly. The executor now journals a 'started' intent
-- (with the call's idempotency key) before invoking the tool and replaces it
-- with the result once the call returns; a resumed run can see a call that
-- started and never finished, and re-sends it with the same idempotency key.
--
-- SQLite cannot widen a CHECK in place, so the table is rebuilt.

PRAGMA foreign_keys = OFF;

CREATE TABLE execution_checkpoints_089 AS SELECT * FROM execution_checkpoints;
DROP TABLE execution_checkpoints;

CREATE TABLE execution_checkpoints (
  execution_id TEXT NOT NULL REFERENCES execution_jobs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('started', 'completed', 'failed')),
  output TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (execution_id, step_id)
);

INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at)
SELECT execution_id, step_id, state, output, metadata, created_at FROM execution_checkpoints_089;
DROP TABLE execution_checkpoints_089;

CREATE INDEX idx_execution_checkpoints_execution ON execution_checkpoints(execution_id, created_at ASC);

PRAGMA foreign_keys = ON;
