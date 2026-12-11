-- Conversation sessions move from JSON files under the CAS path into the
-- database: writes are transactional, rows belong to an organization and
-- are removed with it, and sessions are covered by database backups.
CREATE TABLE conversation_sessions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  app_state_json TEXT NOT NULL DEFAULT '{}',
  message_count INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_conversation_sessions_org ON conversation_sessions(organization_id, created_at);

CREATE TABLE conversation_session_messages (
  session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
