-- 139_user_quota_run_cap.up.sql
-- A per-run cap on what one job may hold of its person's daily allowance.
--
-- Before this migration a job that declared no ceiling on a dimension held
-- all that was left of the person's daily tokens or cost, so a second run
-- started while the first was in flight was refused. Now such a job holds at
-- most run_cap_percent of the daily limit (and never more than is left), so
-- a person may run several jobs at once until the allowance is used. Each
-- job's actual spend is settled on its trace when it ends and the rest of
-- its hold is released. A job that declares its own ceiling (a run's
-- maxCostUsd, an evolution's costBudget) holds that ceiling as before.
--
-- Every existing policy gets the default of 25 percent.

ALTER TABLE user_quotas ADD COLUMN run_cap_percent INTEGER NOT NULL DEFAULT 25
    CHECK (run_cap_percent BETWEEN 1 AND 100);
