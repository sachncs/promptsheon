-- 124_seal_review_tool_calls.up.sql
-- A completed node checkpoint keeps the node's tool calls (arguments and
-- results) under metadata.toolCalls until its review verdict is marked, so a
-- resumed run can review the node with them. They were kept as a plain JSON
-- array; they are now sealed with the vault key (a text value), and erased
-- once the run's job ends, as ExecutionJobRepo.eraseEndedRunToolCalls does.
--
-- Plain arrays written before cannot be sealed here (the vault key is not
-- reachable from SQL), so:
-- - a checkpoint whose job is in a terminal state (completed, failed,
--   cancelled, timed-out), or that has no job, loses them;
-- - a checkpoint whose job may still run or resume (queued, running,
--   paused, partially-completed) keeps null in their
--   place: the node made calls that are no longer kept, so its resumed
--   review fails, as for calls whose vault key is gone, rather than pass the
--   node on a trajectory it never saw.
-- Sealed values are left alone. Running it again changes nothing.

UPDATE execution_checkpoints
SET metadata = json_remove(metadata, '$.toolCalls')
WHERE json_type(metadata, '$.toolCalls') = 'array'
  AND NOT EXISTS (
    SELECT 1 FROM execution_jobs j
    WHERE j.id = execution_checkpoints.execution_id AND j.state NOT IN ('completed', 'failed', 'cancelled', 'timed-out')
  );

UPDATE execution_checkpoints
SET metadata = json_set(metadata, '$.toolCalls', json('null'))
WHERE json_type(metadata, '$.toolCalls') = 'array';
