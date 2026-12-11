-- 094_intent_builds.up.sql
-- Nothing built from a plan recorded which intent version it was for, so a
-- changed intent could not show what had to be rebuilt, and the test cases a
-- builder must never see had nowhere to live apart from the ones it may.
--
-- datasets.sealed marks a dataset whose cases test a build but must not be
-- read while building it (the goal evolver refuses one).
--
-- intent_builds records each capability version built from an intent plan,
-- with the datasets made from the plan's dev and sealed cases. Releases link
-- through their capability version, so they need no column of their own.
--
-- intent_grant_requests holds the access a build asks for, one row per
-- resource and kind of access, until a person grants or denies it.

ALTER TABLE datasets ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1));

CREATE TABLE intent_builds (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  capability_version_id TEXT NOT NULL UNIQUE REFERENCES capability_versions(id) ON DELETE CASCADE,
  dev_dataset_id TEXT REFERENCES datasets(id) ON DELETE SET NULL,
  sealed_dataset_id TEXT REFERENCES datasets(id) ON DELETE SET NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (intent_id, seq) REFERENCES intent_plans(intent_id, seq) ON DELETE CASCADE
);

CREATE INDEX idx_intent_builds_intent ON intent_builds(intent_id, seq);

CREATE TABLE intent_grant_requests (
  id TEXT PRIMARY KEY,
  build_id TEXT NOT NULL REFERENCES intent_builds(id) ON DELETE CASCADE,
  resource TEXT NOT NULL CHECK (length(resource) > 0),
  access TEXT NOT NULL CHECK (access IN ('read', 'write', 'execute')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'granted', 'denied')),
  decided_by TEXT,
  decided_at TEXT,
  CHECK ((status = 'pending') = (decided_by IS NULL AND decided_at IS NULL)),
  UNIQUE (build_id, resource, access)
);
