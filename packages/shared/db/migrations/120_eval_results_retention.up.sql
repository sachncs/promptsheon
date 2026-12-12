-- 120_eval_results_retention.up.sql
-- The retention sweep now also deletes the graded trials of suite runs
-- (eval_suite_trial_results) and the trials callers supplied to them
-- (eval_suite_run_supplied_trials), not only the case results of eval runs.
-- It keeps the runs themselves, so a run whose results it deleted records
-- when, and an interrupted one is never resumed as if it had scored nothing,
-- which would execute and charge again every case it had already scored:
--
-- eval_runs / eval_suite_runs
--   results_purged_at  when the retention sweep deleted the run's results;
--                      null while they are kept.

ALTER TABLE eval_runs ADD COLUMN results_purged_at TEXT DEFAULT NULL;
ALTER TABLE eval_suite_runs ADD COLUMN results_purged_at TEXT DEFAULT NULL;
