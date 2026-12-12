import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { chunkConcept, searchTokens, type KnowledgeConcept } from '@promptsheon/shared';

/**
 * What a chunk search indexes: `plain` is the chunk's own words (title,
 * heading and text), the classic BM25 baseline; `contextual` adds the
 * context Claude wrote to situate the chunk within its concept.
 */
export type ChunkSearchMode = 'plain' | 'contextual';

/** A stored chunk of a concept. */
export interface StoredChunk {
  conceptId: string;
  ordinal: number;
  title: string;
  heading: string;
  text: string;
  textHash: string;
  context: string | null;
}

/** A chunk matching a search, with its BM25 score. */
export interface ChunkMatch extends StoredChunk {
  score: number;
}

/** A chunk still waiting for its context, with the concept it belongs to. */
export interface ChunkToContextualize extends StoredChunk {
  conceptBody: string;
  conceptDescription: string;
}

/** Most chunk candidates rescored per query. */
const MAX_CHUNK_CANDIDATES = 500;
/** Most distinct terms used from one query. */
const MAX_QUERY_TERMS = 16;
/** Shortest query word matched as a prefix; shorter words ("a", "it", "on") match only themselves. */
const MIN_PREFIX_CHARS = 4;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

const COLUMNS: Record<ChunkSearchMode, string> = { plain: '{title heading text}', contextual: '{title heading context text}' };

interface ChunkRow {
  concept_id: string;
  ordinal: number;
  title: string;
  heading: string;
  text: string;
  text_hash: string;
  context: string | null;
}

function toChunk(row: ChunkRow): StoredChunk {
  return {
    conceptId: row.concept_id,
    ordinal: row.ordinal,
    title: row.title,
    heading: row.heading,
    text: row.text,
    textHash: row.text_hash,
    context: row.context,
  };
}

function hashText(heading: string, text: string): string {
  return createHash('sha256').update(`${heading}\n${text}`).digest('hex');
}

function lengths(title: string, heading: string, text: string, context: string | null): { plain: number; contextual: number } {
  const plain = searchTokens(`${title} ${heading} ${text}`).length;
  return { plain, contextual: plain + (context ? searchTokens(context).length : 0) };
}

/** The FTS5 phrase for a query word: quoted, so user text never becomes syntax, and a prefix when long enough. */
function phrase(term: string): string {
  return term.length >= MIN_PREFIX_CHARS ? `"${term}"*` : `"${term}"`;
}

function matches(word: string, term: string): boolean {
  return term.length >= MIN_PREFIX_CHARS ? word.startsWith(term) : word === term;
}

/** Statuses a search may return: drafts only when asked, deprecated never. */
function statuses(includeDrafts: boolean): string {
  return includeDrafts ? "('stable', 'draft')" : "('stable')";
}

/**
 * Persists the chunks of organization knowledge and searches them with
 * BM25 computed over the organization's own chunks, so no other tenant's
 * knowledge shifts a ranking. Every query is scoped to one organization and
 * to concepts an agent may read before any text leaves the database.
 */
export class KnowledgeChunkStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * Rewrites a concept's chunks from its current content. A chunk whose
   * heading and text are unchanged keeps the context written for it. Call
   * inside the transaction that saves the concept, after the concept row.
   */
  replace(organizationId: string, concept: Pick<KnowledgeConcept, 'id' | 'title' | 'description' | 'body'>): void {
    const kept = new Map((this.db.prepare(
      'SELECT text_hash, context, context_by FROM knowledge_chunks WHERE organization_id = ? AND concept_id = ? AND context IS NOT NULL',
    ).all(organizationId, concept.id) as Array<{ text_hash: string; context: string; context_by: string | null }>)
      .map((row) => [row.text_hash, row] as const));
    this.db.prepare('DELETE FROM knowledge_chunks WHERE organization_id = ? AND concept_id = ?').run(organizationId, concept.id);
    const insert = this.db.prepare(`INSERT INTO knowledge_chunks
        (organization_id, concept_id, ordinal, heading, text, text_hash, context, context_by, plain_length, contextual_length)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const chunk of chunkConcept(concept)) {
      const textHash = hashText(chunk.heading, chunk.text);
      const previous = kept.get(textHash);
      const context = previous?.context ?? null;
      const size = lengths(concept.title, chunk.heading, chunk.text, context);
      insert.run(organizationId, concept.id, chunk.ordinal, chunk.heading, chunk.text, textHash, context, previous?.context_by ?? null, size.plain, size.contextual);
    }
  }

  /** Chunks every concept that has none yet, as after the chunk table first appears. Returns how many concepts were chunked. */
  backfill(): number {
    const missing = this.db.prepare(`SELECT organization_id, concept_id, title, description, body FROM knowledge_concepts c
        WHERE NOT EXISTS (SELECT 1 FROM knowledge_chunks k WHERE k.organization_id = c.organization_id AND k.concept_id = c.concept_id)`)
      .all() as Array<{ organization_id: string; concept_id: string; title: string; description: string; body: string }>;
    const fill = this.db.transaction(() => {
      for (const row of missing) {
        this.replace(row.organization_id, { id: row.concept_id, title: row.title, description: row.description, body: row.body });
      }
    });
    fill.immediate();
    return missing.length;
  }

  /** The chunks of one concept, in order. */
  forConcept(organizationId: string, conceptId: string): StoredChunk[] {
    return (this.db.prepare(`SELECT k.concept_id, k.ordinal, c.title, k.heading, k.text, k.text_hash, k.context
        FROM knowledge_chunks k JOIN knowledge_concepts c ON c.organization_id = k.organization_id AND c.concept_id = k.concept_id
        WHERE k.organization_id = ? AND k.concept_id = ? ORDER BY k.ordinal`).all(organizationId, conceptId) as ChunkRow[]).map(toChunk);
  }

  /**
   * Chunks of concepts an agent may read that have no context yet, oldest
   * concept first, at most `limit`.
   */
  uncontextualized(organizationId: string, limit: number): ChunkToContextualize[] {
    const rows = this.db.prepare(`SELECT k.concept_id, k.ordinal, c.title, k.heading, k.text, k.text_hash, k.context, c.body, c.description
        FROM knowledge_chunks k JOIN knowledge_concepts c ON c.organization_id = k.organization_id AND c.concept_id = k.concept_id
        WHERE k.organization_id = ? AND k.context IS NULL AND c.status != 'deprecated'
        ORDER BY c.created_at, k.concept_id, k.ordinal LIMIT ?`).all(organizationId, limit) as Array<ChunkRow & { body: string; description: string }>;
    return rows.map((row) => ({ ...toChunk(row), conceptBody: row.body, conceptDescription: row.description }));
  }

  /**
   * Records the context written for a chunk, unless the chunk has changed
   * since it was read (its text hash differs), in which case nothing is
   * written and false is returned.
   */
  setContext(organizationId: string, chunk: Pick<StoredChunk, 'conceptId' | 'ordinal' | 'textHash' | 'title' | 'heading' | 'text'>, context: string, by: string): boolean {
    const size = lengths(chunk.title, chunk.heading, chunk.text, context);
    const result = this.db.prepare(`UPDATE knowledge_chunks SET context = ?, context_by = ?, contextual_length = ?
        WHERE organization_id = ? AND concept_id = ? AND ordinal = ? AND text_hash = ?`)
      .run(context, by, size.contextual, organizationId, chunk.conceptId, chunk.ordinal, chunk.textHash);
    return result.changes > 0;
  }

  /**
   * Chunks matching `query`, best first, scored with BM25 (k1 1.2, b 0.75)
   * over the organization's readable chunks. A query word of four or more
   * characters matches as a prefix, a shorter one exactly; every word is
   * quoted, so user text can never inject FTS5 syntax.
   */
  search(organizationId: string, query: string, options: { mode: ChunkSearchMode; limit: number; includeDrafts?: boolean }): ChunkMatch[] {
    const terms = [...new Set(searchTokens(query))].slice(0, MAX_QUERY_TERMS);
    if (terms.length === 0) return [];
    const eligible = statuses(options.includeDrafts ?? false);
    const columns = COLUMNS[options.mode];
    const corpus = this.db.prepare(`SELECT COUNT(*) AS n, AVG(${options.mode === 'plain' ? 'k.plain_length' : 'k.contextual_length'}) AS avg
        FROM knowledge_chunks k JOIN knowledge_concepts c ON c.organization_id = k.organization_id AND c.concept_id = k.concept_id
        WHERE k.organization_id = ? AND c.status IN ${eligible}`).get(organizationId) as { n: number; avg: number | null };
    if (corpus.n === 0) return [];
    const matchingCount = this.db.prepare(`SELECT COUNT(*) AS n FROM knowledge_chunks_fts f
        JOIN knowledge_concepts c ON c.organization_id = f.organization_id AND c.concept_id = f.concept_id
        WHERE knowledge_chunks_fts MATCH ? AND f.organization_id = ? AND c.status IN ${eligible}`);
    const documentFrequency = new Map(terms.map((term) =>
      [term, (matchingCount.get(`${columns} : ${phrase(term)}`, organizationId) as { n: number }).n] as const));
    const rows = this.db.prepare(`SELECT k.concept_id, k.ordinal, c.title, k.heading, k.text, k.text_hash, k.context,
          k.plain_length, k.contextual_length
        FROM knowledge_chunks_fts f
        JOIN knowledge_chunks k ON k.organization_id = f.organization_id AND k.concept_id = f.concept_id AND k.ordinal = f.ordinal
        JOIN knowledge_concepts c ON c.organization_id = k.organization_id AND c.concept_id = k.concept_id
        WHERE knowledge_chunks_fts MATCH ? AND f.organization_id = ? AND c.status IN ${eligible}
        ORDER BY bm25(knowledge_chunks_fts), k.concept_id, k.ordinal LIMIT ?`)
      .all(`${columns} : (${terms.map(phrase).join(' OR ')})`, organizationId, MAX_CHUNK_CANDIDATES) as Array<ChunkRow & { plain_length: number; contextual_length: number }>;
    const averageLength = corpus.avg && corpus.avg > 0 ? corpus.avg : 1;
    return rows
      .map((row) => {
        const indexed = searchTokens([row.title, row.heading, options.mode === 'contextual' ? row.context ?? '' : '', row.text].join(' '));
        const length = options.mode === 'plain' ? row.plain_length : row.contextual_length;
        let score = 0;
        for (const term of terms) {
          const frequency = indexed.filter((word) => matches(word, term)).length;
          if (frequency === 0) continue;
          const df = documentFrequency.get(term) ?? 0;
          const idf = Math.log(1 + (corpus.n - df + 0.5) / (df + 0.5));
          score += idf * (frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + BM25_B * (length / averageLength)));
        }
        return { ...toChunk(row), score };
      })
      .sort((left, right) => right.score - left.score || left.conceptId.localeCompare(right.conceptId) || left.ordinal - right.ordinal)
      .slice(0, options.limit);
  }
}
