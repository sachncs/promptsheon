-- 092_intents.up.sql
-- Agents were planned straight from a free-text request, so nothing recorded
-- what the user meant, what was assumed or which outputs they had agreed were
-- right, and nothing linked a built agent back to that.
--
-- intents keeps one row per request, owned by a workspace. intent_versions is
-- its append-only history of IntentSpec versions: seq counts from 1 per intent;
-- hash is the spec's content address (a spec can recur, so it is not a key);
-- cause says what made the version. head_seq names the current version and
-- confirmed_seq the version the user confirmed for building, if any.

CREATE TABLE intents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  request TEXT NOT NULL CHECK (length(request) > 0),
  created_by TEXT NOT NULL,
  head_seq INTEGER NOT NULL CHECK (head_seq >= 1),
  confirmed_seq INTEGER CHECK (confirmed_seq IS NULL OR (confirmed_seq >= 1 AND confirmed_seq <= head_seq)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_intents_org_workspace ON intents(org_id, workspace_id, created_at);

CREATE TABLE intent_versions (
  intent_id TEXT NOT NULL REFERENCES intents(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  hash TEXT NOT NULL CHECK (length(hash) = 64),
  spec_json TEXT NOT NULL,
  restatement TEXT NOT NULL,
  questions_json TEXT NOT NULL,
  cause TEXT NOT NULL CHECK (cause IN ('elicited', 'answered', 'example-reviewed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (intent_id, seq)
);
