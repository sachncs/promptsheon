-- 112_eval_suite_run_resume.up.sql
-- An interrupted suite run can be resumed when its remaining trials can be
-- produced again exactly as the run planned them, so the resumed run grades
-- the same trials it would have and keeps the ones it already graded:
--   planned_case_ids  JSON array of the dataset case behind each trial, in
--                     order, for a run that executes a manifest on a
--                     dataset's cases. Cases are never edited, only added or
--                     deleted, so an id names fixed inputs. Null for a run
--                     whose trials a caller supplied: those were never kept,
--                     so such a run cannot be resumed.
--   attempt           which working of the run owns it, 1 for its first. A
--                     resume makes the next attempt the owner, and a server
--                     still working on an earlier one can no longer beat,
--                     record a trial or end the run.

ALTER TABLE eval_suite_runs ADD COLUMN planned_case_ids TEXT DEFAULT NULL;

ALTER TABLE eval_suite_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1);
