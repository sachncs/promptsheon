-- Organization knowledge stored as Open Knowledge Format concepts. The
-- concept ID is the OKF bundle path without ".md", so an exported bundle
-- reproduces identity exactly. List-valued frontmatter families are JSON.
-- Concepts are never deleted: deprecation keeps what an agent once read
-- traceable through (concept_id, revision, content_hash).
CREATE TABLE IF NOT EXISTS knowledge_concepts (
  organization_id TEXT NOT NULL,
  concept_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (length(type) > 0),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  resource TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  relations_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  generated_json TEXT,
  verified_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('draft', 'stable', 'deprecated')),
  stale_after TEXT,
  body TEXT NOT NULL DEFAULT '',
  extensions_json TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, concept_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_concepts_status
  ON knowledge_concepts (organization_id, status);

-- Full-text index kept in step with knowledge_concepts by triggers, so a
-- write can never leave search returning stale or missing concepts.
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  organization_id UNINDEXED,
  concept_id UNINDEXED,
  title,
  aliases,
  tags,
  description,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS knowledge_concepts_fts_insert AFTER INSERT ON knowledge_concepts BEGIN
  INSERT INTO knowledge_fts (organization_id, concept_id, title, aliases, tags, description, body)
  VALUES (new.organization_id, new.concept_id, new.title, new.aliases_json, new.tags_json, new.description, new.body);
END;

CREATE TRIGGER IF NOT EXISTS knowledge_concepts_fts_update AFTER UPDATE ON knowledge_concepts BEGIN
  DELETE FROM knowledge_fts WHERE organization_id = old.organization_id AND concept_id = old.concept_id;
  INSERT INTO knowledge_fts (organization_id, concept_id, title, aliases, tags, description, body)
  VALUES (new.organization_id, new.concept_id, new.title, new.aliases_json, new.tags_json, new.description, new.body);
END;

-- Append-only change history, rendered as the bundle's log.md.
CREATE TABLE IF NOT EXISTS knowledge_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT NOT NULL,
  concept_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'verify', 'deprecate', 'import')),
  actor TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_knowledge_log_org_time
  ON knowledge_log (organization_id, created_at);
