-- 135_cost_rollups_from_ledger.up.sql
-- capability_cost_rollups becomes the daily summary of cost_ledger.
--
-- The rollups were written only by POST /api/analytics/rollups, which no run
-- ever called, so Cost & analytics and the budget forecast saw no spend while
-- the spend alerts, which read cost_ledger, reported it. Now the ledger adds
-- each call it books to its day's rollup in the same transaction
-- (SqliteCostLedger.record), and the endpoint is gone. cost_ledger keeps a
-- call for seven days (the daily caps need no more); the rollup keeps the day.
--
-- org_id: the organization the spend was booked to, as in cost_ledger.
-- capability_id: what the spend was billed to, as in cost_ledger: a
--   capability's id, or the label of a platform agent such as
--   'intent-planner' or 'eval-judge'. Not a foreign key for that reason.
-- day: the UTC date the call was booked.
-- cost_usd: the sum of the day's booked spend, estimated spend included.
-- calls: how many calls were booked.
--
-- The old rows were whatever had been posted by hand (synthetic numbers by
-- the page's own description) and are not carried over. The days still in
-- cost_ledger are rolled up from it instead.

DROP TABLE capability_cost_rollups;

CREATE TABLE capability_cost_rollups (
    org_id TEXT NOT NULL,
    capability_id TEXT NOT NULL,
    day TEXT NOT NULL,
    cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
    calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
    PRIMARY KEY (org_id, capability_id, day)
);

CREATE INDEX idx_cost_rollups_org_day ON capability_cost_rollups(org_id, day);

INSERT INTO capability_cost_rollups (org_id, capability_id, day, cost_usd, calls)
SELECT org_id, capability_id, date(recorded_at / 1000, 'unixepoch'), SUM(cost_usd), COUNT(*)
FROM cost_ledger
GROUP BY org_id, capability_id, date(recorded_at / 1000, 'unixepoch');
