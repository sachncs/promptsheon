-- 118_eval_run_resume_completeness.up.sql
-- Every interrupted evaluation run can now continue from what it had already
-- scored, instead of being started again (and paying again for it):
--
-- eval_suite_run_supplied_trials
--   The trials a caller supplied to a suite run (POST /api/eval-suites/:id/run),
--   kept while the run may still need them, so an interrupted run grades only
--   the ones it had not graded. One row per run, bounded by the request body
--   limit; dropped once the run completes, fails or is cancelled (its graded
--   trials are kept in eval_suite_trial_results). Kept apart from
--   eval_suite_runs so listing runs never reads them.
--
-- eval_runs
--   planned_case_ids  JSON array of the dataset cases the run scores, in
--                     order, recorded when it starts. Cases are never edited,
--                     only added or deleted, so an id names fixed inputs, and
--                     a continuation scores exactly the cases left.
--   evaluation_id     the release evaluation a release run belongs to: the
--                     runs one evaluation started, one per dataset. Null for
--                     external runs and release runs started before 118.
--   resumed_from      on a continuation, the interrupted run it continues;
--                     it starts with that run's results copied.
--   resumed_as        on an interrupted run, the continuation that took it
--                     over. A run is continued at most once, and a server
--                     still working on it can no longer beat or end the
--                     continuation, which is a different row.

CREATE TABLE eval_suite_run_supplied_trials (
    run_id TEXT PRIMARY KEY REFERENCES eval_suite_runs(id) ON DELETE CASCADE,
    trials_json TEXT NOT NULL
);

ALTER TABLE eval_runs ADD COLUMN planned_case_ids TEXT DEFAULT NULL;
ALTER TABLE eval_runs ADD COLUMN evaluation_id TEXT DEFAULT NULL;
ALTER TABLE eval_runs ADD COLUMN resumed_from TEXT DEFAULT NULL;
ALTER TABLE eval_runs ADD COLUMN resumed_as TEXT DEFAULT NULL;

CREATE INDEX idx_eval_runs_evaluation ON eval_runs(evaluation_id) WHERE evaluation_id IS NOT NULL;
