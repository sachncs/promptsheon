-- Retrievable sections of a concept. A concept's chunks are rewritten with
-- every save of the concept, in the same transaction. `context` is a short
-- note written by Claude that situates the chunk within its concept; it is
-- indexed alongside the chunk's text and kept across saves while the
-- chunk's text (`text_hash`) is unchanged.
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  organization_id TEXT NOT NULL,
  concept_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  heading TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  context TEXT,
  context_by TEXT,
  -- Token counts of what each retrieval mode indexes, for BM25 length normalisation.
  plain_length INTEGER NOT NULL CHECK (plain_length >= 0),
  contextual_length INTEGER NOT NULL CHECK (contextual_length >= 0),
  PRIMARY KEY (organization_id, concept_id, ordinal),
  FOREIGN KEY (organization_id, concept_id)
    REFERENCES knowledge_concepts (organization_id, concept_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_uncontextualized
  ON knowledge_chunks (organization_id) WHERE context IS NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(
  organization_id UNINDEXED,
  concept_id UNINDEXED,
  ordinal UNINDEXED,
  title,
  heading,
  context,
  text,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS knowledge_chunks_fts_insert AFTER INSERT ON knowledge_chunks BEGIN
  INSERT INTO knowledge_chunks_fts (organization_id, concept_id, ordinal, title, heading, context, text)
  VALUES (
    new.organization_id, new.concept_id, new.ordinal,
    (SELECT title FROM knowledge_concepts WHERE organization_id = new.organization_id AND concept_id = new.concept_id),
    new.heading, COALESCE(new.context, ''), new.text);
END;

CREATE TRIGGER IF NOT EXISTS knowledge_chunks_fts_delete AFTER DELETE ON knowledge_chunks BEGIN
  DELETE FROM knowledge_chunks_fts
  WHERE organization_id = old.organization_id AND concept_id = old.concept_id AND ordinal = old.ordinal;
END;

CREATE TRIGGER IF NOT EXISTS knowledge_chunks_fts_update AFTER UPDATE ON knowledge_chunks BEGIN
  DELETE FROM knowledge_chunks_fts
  WHERE organization_id = old.organization_id AND concept_id = old.concept_id AND ordinal = old.ordinal;
  INSERT INTO knowledge_chunks_fts (organization_id, concept_id, ordinal, title, heading, context, text)
  VALUES (
    new.organization_id, new.concept_id, new.ordinal,
    (SELECT title FROM knowledge_concepts WHERE organization_id = new.organization_id AND concept_id = new.concept_id),
    new.heading, COALESCE(new.context, ''), new.text);
END;
