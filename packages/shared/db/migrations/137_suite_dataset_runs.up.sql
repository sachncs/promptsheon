-- 137_suite_dataset_runs.up.sql
-- A suite graded only the outputs a caller pasted, so a dataset could not be
-- run through it. A suite now picks datasets of its capability, and running
-- it executes the capability's current release on each of their cases and
-- grades the answers with the suite's graders and threshold. Each dataset's
-- run is an ordinary eval run, so the eval lists, results and cancel serve it:
--
-- eval_suite_datasets
--   The datasets a suite runs, in the order they were picked. A dataset or
--   suite deleted takes its rows with it.
--
-- eval_runs
--   source            gains 'suite': the product executed a release on the
--                     cases, as for 'release', but graded with a suite's
--                     graders rather than the release's scorer. Such a run
--                     never promotes or keeps a release: only 'release' runs
--                     do. SQLite cannot widen a CHECK in place, so the table
--                     is rebuilt with its rows.
--   suite_id          the suite whose graders scored a 'suite' run; null for
--                     other runs, and once the suite is deleted.
--   suite_version_id  the suite version whose graders and threshold it used.

CREATE TABLE eval_suite_datasets (
    suite_id   TEXT NOT NULL REFERENCES eval_suites(id) ON DELETE CASCADE,
    dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
    position   INTEGER NOT NULL CHECK (position >= 0),
    PRIMARY KEY (suite_id, dataset_id)
);

CREATE INDEX idx_eval_suite_datasets_dataset ON eval_suite_datasets(dataset_id);

PRAGMA foreign_keys = OFF;

CREATE TABLE eval_runs_137 AS SELECT * FROM eval_runs;

DROP TABLE eval_runs;

CREATE TABLE eval_runs (
    id                 TEXT PRIMARY KEY,
    release_id         TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
    dataset_id         TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
    scorer             TEXT NOT NULL,
    score              REAL NOT NULL DEFAULT 0,
    passed             INTEGER NOT NULL DEFAULT 0,
    failed             INTEGER NOT NULL DEFAULT 0,
    total              INTEGER NOT NULL DEFAULT 0,
    status             TEXT NOT NULL DEFAULT 'running',
    started_at         DATETIME NOT NULL,
    finished_at        DATETIME,
    source             TEXT NOT NULL DEFAULT 'external' CHECK (source IN ('release', 'external', 'suite')),
    started_by         TEXT DEFAULT NULL,
    heartbeat_at       TEXT DEFAULT NULL,
    error              TEXT DEFAULT NULL,
    planned_case_ids   TEXT DEFAULT NULL,
    evaluation_id      TEXT DEFAULT NULL,
    resumed_from       TEXT DEFAULT NULL,
    resumed_as         TEXT DEFAULT NULL,
    results_purged_at  TEXT DEFAULT NULL,
    fresh_start_reason TEXT DEFAULT NULL,
    suite_id           TEXT DEFAULT NULL REFERENCES eval_suites(id) ON DELETE SET NULL,
    suite_version_id   TEXT DEFAULT NULL REFERENCES eval_suite_versions(id) ON DELETE SET NULL
);

INSERT INTO eval_runs (
    id, release_id, dataset_id, scorer, score, passed, failed, total, status, started_at, finished_at,
    source, started_by, heartbeat_at, error, planned_case_ids, evaluation_id, resumed_from, resumed_as,
    results_purged_at, fresh_start_reason, suite_id, suite_version_id
)
SELECT
    id, release_id, dataset_id, scorer, score, passed, failed, total, status, started_at, finished_at,
    source, started_by, heartbeat_at, error, planned_case_ids, evaluation_id, resumed_from, resumed_as,
    results_purged_at, fresh_start_reason, NULL, NULL
FROM eval_runs_137;

DROP TABLE eval_runs_137;

CREATE INDEX idx_eval_runs_release_status_started ON eval_runs(release_id, status, started_at DESC);
CREATE INDEX idx_eval_runs_running ON eval_runs(status, heartbeat_at) WHERE status = 'running';
CREATE INDEX idx_eval_runs_evaluation ON eval_runs(evaluation_id) WHERE evaluation_id IS NOT NULL;
CREATE INDEX idx_eval_runs_suite ON eval_runs(suite_id, started_at DESC) WHERE suite_id IS NOT NULL;

PRAGMA foreign_keys = ON;
