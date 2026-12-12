-- 119_attempt_spend_and_canceller.up.sql
-- A manifest run that a time limit or a cancel stopped left no trace, so
-- whoever waited on it (the Steward, for an outcome or an Architect dev case)
-- charged it its whole run budget. Each attempt now keeps what it spent as it
-- goes:
--   spent_usd      what the attempt's model calls settled, apart from spend
--                  journaled by earlier attempts of the same run;
--   in_flight_usd  the cost-cap reservations of its calls still in flight,
--                  each a call's worst-case estimate;
--   spend_settled  1 once the attempt's handler returned, so what it reported
--                  is final. An attempt whose report could not be written is
--                  never marked settled, and is charged as unknown.
-- A run's spend is the sum of spent_usd and in_flight_usd over its attempts.
--
-- A goal evolution queued before its starter was recorded has no actor, so
-- only an admin may cancel it, and its cancel recorded no decision.
-- cancelled_by keeps who cancelled a job, so such a cancel is recorded as the
-- cancelling admin's decision.

ALTER TABLE execution_attempts ADD COLUMN spent_usd REAL NOT NULL DEFAULT 0 CHECK (spent_usd >= 0);
ALTER TABLE execution_attempts ADD COLUMN in_flight_usd REAL NOT NULL DEFAULT 0 CHECK (in_flight_usd >= 0);
ALTER TABLE execution_attempts ADD COLUMN spend_settled INTEGER NOT NULL DEFAULT 0 CHECK (spend_settled IN (0, 1));

ALTER TABLE execution_jobs ADD COLUMN cancelled_by TEXT;
