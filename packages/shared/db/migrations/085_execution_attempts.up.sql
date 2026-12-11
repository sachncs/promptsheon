-- One row per claimed attempt of a durable execution job: which worker ran
-- it, when, and how it ended. A retry no longer overwrites why the earlier
-- attempt failed.
CREATE TABLE execution_attempts (
  job_id TEXT NOT NULL REFERENCES execution_jobs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  worker_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  outcome TEXT CHECK (outcome IN ('completed', 'failed', 'timed-out', 'retried', 'cancelled', 'lease-expired')),
  error TEXT,
  PRIMARY KEY (job_id, attempt)
);
