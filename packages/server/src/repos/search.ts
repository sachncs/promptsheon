import type Database from 'better-sqlite3';

/** One search hit with the kind and id of the resource, a title and a body excerpt. */
export interface SearchResult {
  kind: string;
  resourceId: string;
  title: string;
  body: string;
}

/** Most hits one search returns. */
const SEARCH_LIMIT = 50;

/** Provides full-text search over the materialized application index, one organization at a time. */
export class SearchRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Returns up to 50 rows of `organizationId` matching the FTS5 `query`, best match first,
   * optionally only those of `kind`. Rows of any other organization are never read.
   */
  search(organizationId: string, query: string, kind?: string): SearchResult[] {
    const where = kind ? 'AND kind = ?' : '';
    const params: unknown[] = [query, organizationId];
    if (kind) params.push(kind);
    params.push(SEARCH_LIMIT);
    const rows = this.db
      .prepare(
        `SELECT kind, resource_id, title, body
         FROM search_index
         WHERE search_index MATCH ? AND organization_id = ? ${where}
         ORDER BY rank
         LIMIT ?`,
      )
      .all(...params) as Array<{
      kind: string;
      resource_id: string;
      title: string;
      body: string;
    }>;
    return rows.map((row) => ({
      kind: row.kind,
      resourceId: row.resource_id,
      title: row.title,
      body: row.body,
    }));
  }
}
