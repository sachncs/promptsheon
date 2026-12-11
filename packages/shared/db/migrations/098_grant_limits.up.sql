-- 098_grant_limits.up.sql
-- A grant was limited only in time: until it expired, the agent could call
-- the granted tool without end and on data of any sensitivity. A grant now
-- carries a budget, the most calls it allows (calls_used counts them), and
-- a data ceiling, the most sensitive data class the tool may touch. Only a
-- granted request carries them; grants made before this keep neither, and
-- are unlimited in calls and data until they expire.

ALTER TABLE intent_grant_requests ADD COLUMN max_calls INTEGER
  CHECK (max_calls IS NULL OR (status = 'granted' AND max_calls > 0));
ALTER TABLE intent_grant_requests ADD COLUMN calls_used INTEGER NOT NULL DEFAULT 0
  CHECK (calls_used >= 0 AND (max_calls IS NULL OR calls_used <= max_calls));
ALTER TABLE intent_grant_requests ADD COLUMN data_ceiling TEXT
  CHECK (data_ceiling IS NULL OR (status = 'granted' AND data_ceiling IN ('public', 'internal', 'confidential', 'restricted')));
