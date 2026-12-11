-- 097_agent_memory.up.sql
-- An agent specification could ask for session or persistent memory, but
-- nothing kept or read it. agent_memories holds what a completed run
-- produced, so later runs of the same agent version can read it.
--
-- scope is 'session' (one caller's runs: actor_id is set) or 'persistent'
-- (every caller of the agent version: actor_id is NULL). An entry is the
-- run's output verbatim, tied to its run by execution_id and output_hash,
-- so it can always be checked against the run it came from. A run that read
-- flagged content leaves a 'quarantined' entry that is never read back.
CREATE TABLE agent_memories (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  agent_hash TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('session', 'persistent')),
  actor_id TEXT,
  execution_id TEXT NOT NULL,
  content TEXT NOT NULL,
  output_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('kept', 'quarantined')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  CHECK ((scope = 'session') = (actor_id IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  UNIQUE (organization_id, execution_id)
);
CREATE INDEX idx_agent_memories_recall ON agent_memories(organization_id, workspace_id, agent_hash, scope, actor_id, created_at);
