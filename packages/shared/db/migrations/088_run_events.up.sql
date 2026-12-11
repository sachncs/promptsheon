-- 088_run_events.up.sql
-- Events of a run (node started, completed, failed, blocked; run completed)
-- went only to subscribers in the process that ran it. A durable run can be
-- claimed by any server, so a caller streaming its run from another process
-- saw no progress, and a client that reconnected lost what it missed.
--
-- run_events keeps each run's events in order: seq counts from 1 per
-- (organization, run). Streams read from it, so they work whichever process
-- runs the job, and resume after the last sequence a client saw
-- (Last-Event-ID). Events are pruned after a retention window.

CREATE TABLE run_events (
  organization_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, run_id, seq)
);

CREATE INDEX idx_run_events_created ON run_events(created_at);
