-- 140_canary_live_scores.up.sql
-- Canary judged on live traffic per segment.
--
-- canary_live_sample_rate: the share (0 to 1) of a canary's live runs, and of
-- its stable release's runs for requests in the canary's segment, that are
-- scored with the release's scorers. NULL means the default of 0.05; 0 turns
-- live scoring off. Each sample of a judged scorer is a model call.
--
-- canary_live_scores: one row per sampled live run. arm says which side of
-- the comparison it is on: 'canary' (served by the canary) or 'stable'
-- (served by the stable release for a request the canary's segment matched).
-- outcome is 'pass' or 'fail' when it was scored, 'error' when the scorer
-- could not score it (a refused or failed judge call), and 'unscored' when
-- the scorer needs a reference answer and none was known for the run's
-- inputs. Only 'pass' and 'fail' enter the comparison. cost_usd is what the
-- scoring spent; it is also booked on the cost ledger.

ALTER TABLE releases ADD COLUMN canary_live_sample_rate REAL
    CHECK (canary_live_sample_rate IS NULL OR (canary_live_sample_rate >= 0 AND canary_live_sample_rate <= 1));

CREATE TABLE canary_live_scores (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  canary_release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  arm TEXT NOT NULL CHECK (arm IN ('canary', 'stable')),
  execution_job_id TEXT NOT NULL UNIQUE,
  scorer TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'error', 'unscored')),
  reason TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  scored_at TEXT NOT NULL
);

CREATE INDEX idx_canary_live_scores_canary
  ON canary_live_scores (organization_id, canary_release_id, scored_at);
