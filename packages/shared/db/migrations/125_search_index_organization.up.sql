-- 125_search_index_organization.up.sql
-- GET /api/search read the full-text index with no organization filter, so
-- the first writer to fill it would have shown every organization's rows to
-- every caller. Each row now names the organization it belongs to, and
-- SearchRepo.search reads only the caller's:
--
-- search_index
--   organization_id  the organization whose resource the row indexes;
--                    unindexed, matched exactly, never searched as text.
--
-- An FTS5 table cannot take a new column, so the index is rebuilt. Nothing
-- has written it, and a row written before carries no organization that
-- could be trusted, so the rebuilt index starts empty rather than guess one.

DROP TABLE IF EXISTS search_index;

CREATE VIRTUAL TABLE search_index USING fts5(
    organization_id UNINDEXED,
    kind UNINDEXED,
    resource_id UNINDEXED,
    title,
    body,
    tokenize = 'unicode61 remove_diacritics 2'
);
