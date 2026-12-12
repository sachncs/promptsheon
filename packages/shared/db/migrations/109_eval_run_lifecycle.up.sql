-- 109_eval_run_lifecycle.up.sql
-- Suite runs (POST /api/eval-suites/:id/run and /execute), external eval runs
-- (POST /api/eval/run) and release evaluations ran inside the HTTP request or
-- an unrecorded in-process task: nothing could cancel them, and a run its
-- server stopped during stayed 'running' forever. They now run in the
-- background, owned by the row that records them:
--   started_by    the member who started the run; null for the platform's own
--                 (scheduled) runs. Only they or an admin may cancel it.
--   heartbeat_at  refreshed while a server works on the run. A running row
--                 whose heartbeat went stale lost its server and is ended as
--                 interrupted by the next reconciliation; a null heartbeat is
--                 an external run created but not yet started.
-- Both gain two end states that measured nothing, so no gate counts them:
-- 'cancelled' (a person stopped the run) and 'interrupted' (its server
-- stopped). Suite runs need their table rebuilt for the CHECK; eval runs keep
-- a free-text status and gain an error column.

PRAGMA foreign_keys = OFF;

CREATE TABLE eval_suite_runs_109 AS SELECT * FROM eval_suite_runs;

DROP TABLE eval_suite_runs;

CREATE TABLE eval_suite_runs (
    id TEXT PRIMARY KEY,
    suite_id TEXT NOT NULL REFERENCES eval_suites(id) ON DELETE CASCADE,
    suite_version_id TEXT NOT NULL REFERENCES eval_suite_versions(id) ON DELETE RESTRICT,
    n INTEGER NOT NULL,
    k INTEGER NOT NULL,
    pass_at_k REAL NOT NULL DEFAULT 0,
    raw_score REAL NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    borderline_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
    started_at DATETIME NOT NULL,
    finished_at DATETIME,
    error TEXT,
    pass_hat_k REAL NOT NULL DEFAULT 0 CHECK (pass_hat_k >= 0 AND pass_hat_k <= 1),
    subject_hash TEXT DEFAULT NULL,
    dataset_id TEXT DEFAULT NULL,
    started_by TEXT DEFAULT NULL,
    heartbeat_at TEXT DEFAULT NULL
);

-- Every suite run so far ran inside a request, so one still running has a
-- server working on it or none: its start stands in for a heartbeat, and the
-- reconciliation ends it once that is stale.
INSERT INTO eval_suite_runs (
    id, suite_id, suite_version_id, n, k, pass_at_k, raw_score, passed, borderline_count,
    status, started_at, finished_at, error, pass_hat_k, subject_hash, dataset_id, started_by, heartbeat_at
)
SELECT
    id, suite_id, suite_version_id, n, k, pass_at_k, raw_score, passed, borderline_count,
    status, started_at, finished_at, error, pass_hat_k, subject_hash, dataset_id, NULL,
    CASE WHEN status = 'running' THEN started_at ELSE NULL END
FROM eval_suite_runs_109;

DROP TABLE eval_suite_runs_109;

CREATE INDEX idx_eval_suite_runs_suite ON eval_suite_runs(suite_id, started_at DESC);
CREATE INDEX idx_eval_suite_runs_running ON eval_suite_runs(status, heartbeat_at) WHERE status = 'running';

PRAGMA foreign_keys = ON;

ALTER TABLE eval_runs ADD COLUMN started_by TEXT DEFAULT NULL;
ALTER TABLE eval_runs ADD COLUMN heartbeat_at TEXT DEFAULT NULL;
ALTER TABLE eval_runs ADD COLUMN error TEXT DEFAULT NULL;

-- A release run, or an external run that recorded a result, was started by a
-- server; one still running is treated like a suite run above. An external
-- run with no result may never have been started, and stays startable.
UPDATE eval_runs SET heartbeat_at = started_at
WHERE status = 'running'
  AND (source = 'release' OR EXISTS (SELECT 1 FROM eval_results r WHERE r.run_id = eval_runs.id));

CREATE INDEX idx_eval_runs_running ON eval_runs(status, heartbeat_at) WHERE status = 'running';
