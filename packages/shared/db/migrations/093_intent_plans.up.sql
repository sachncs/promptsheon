-- 093_intent_plans.up.sql
-- A plan for building what an intent asks for must name the exact intent
-- version it came from, so a later change to the intent shows the plan is
-- out of date instead of silently building against an older meaning.
--
-- One plan per intent version; planning the same version again replaces it.
-- The composite key to intent_versions makes a plan for a version that does
-- not exist impossible, and deleting an intent deletes its plans.

CREATE TABLE intent_plans (
  intent_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  intent_hash TEXT NOT NULL CHECK (length(intent_hash) = 64),
  plan_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (intent_id, seq),
  FOREIGN KEY (intent_id, seq) REFERENCES intent_versions(intent_id, seq) ON DELETE CASCADE
);
