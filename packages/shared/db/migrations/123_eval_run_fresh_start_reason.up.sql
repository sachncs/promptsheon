-- 123_eval_run_fresh_start_reason.up.sql
-- A release evaluation that could not continue the release's interrupted
-- one starts afresh, executing (and charging) every case again. Why was
-- answered once, to the request that started it; it is now kept on each run
-- of the new evaluation, so a later read can still say why:
--
-- eval_runs
--   fresh_start_reason  why this run's evaluation started afresh instead of
--                       continuing the interrupted one; null when it
--                       continued one, or there was none to continue.

ALTER TABLE eval_runs ADD COLUMN fresh_start_reason TEXT DEFAULT NULL;
