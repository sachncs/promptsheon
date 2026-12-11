import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  searchTokens,
  serializeConcept,
  type KnowledgeConcept,
  type KnowledgeRelation,
  type KnowledgeSource,
  type KnowledgeStatus,
  type TrustEvent,
} from '@promptsheon/shared';
import { KnowledgeChunkStore } from './knowledge-chunks.js';
import { SQL_NOW } from './sql-time.js';

/** A concept as stored for one organization, with its revision identity. */
export interface StoredConcept extends KnowledgeConcept {
  organizationId: string;
  /** Increments on every write, starting at 1. */
  revision: number;
  /** SHA-256 of the concept's serialised OKF file at this revision. */
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

/** Kinds of change recorded in the knowledge log. */
export type KnowledgeAction = 'create' | 'update' | 'verify' | 'deprecate' | 'import';

/** One knowledge log entry. */
export interface KnowledgeLogEntry {
  conceptId: string;
  action: KnowledgeAction;
  actor: string;
  revision: number;
  createdAt: string;
}

/** One full-text match. Higher scores are better. */
export interface KnowledgeMatch {
  conceptId: string;
  score: number;
}

/** Raised when a write names a revision that is no longer current. */
export class KnowledgeRevisionConflictError extends Error {
  constructor(public readonly conceptId: string, public readonly currentRevision: number | null) {
    super(`concept ${conceptId} is at revision ${currentRevision ?? 'none'}`);
    this.name = 'KnowledgeRevisionConflictError';
  }
}

/** Most concepts one organization may hold; bounds full-graph reads. */
export const MAX_CONCEPTS_PER_ORG = 5_000;
/** Most search terms used from one query. */
const MAX_QUERY_TERMS = 16;
/**
 * Field weights for ranking, in knowledge_fts column order: naming a concept
 * outweighs mentioning it.
 */
const FIELD_WEIGHTS = { title: 10, aliases: 8, tags: 4, description: 3, body: 1 } as const;
type SearchField = keyof typeof FIELD_WEIGHTS;
const SEARCH_FIELDS = Object.keys(FIELD_WEIGHTS) as SearchField[];
/** BM25 term-frequency saturation. */
const BM25_K1 = 1.2;
/** Most full-text candidates rescored per query. */
const MAX_SEARCH_CANDIDATES = 500;
/** FTS5 bm25 weights (two UNINDEXED key columns first), used only to choose candidates. */
const CANDIDATE_BM25_WEIGHTS = ['0', '0', ...SEARCH_FIELDS.map((field) => String(FIELD_WEIGHTS[field]))].join(', ');

interface ConceptRow {
  organization_id: string;
  concept_id: string;
  type: string;
  title: string;
  description: string;
  resource: string | null;
  tags_json: string;
  aliases_json: string;
  relations_json: string;
  sources_json: string;
  generated_json: string | null;
  verified_json: string;
  status: KnowledgeStatus;
  stale_after: string | null;
  body: string;
  extensions_json: string;
  content_hash: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

function toConcept(row: ConceptRow): StoredConcept {
  const generated = row.generated_json ? (JSON.parse(row.generated_json) as TrustEvent) : undefined;
  return {
    organizationId: row.organization_id,
    id: row.concept_id,
    type: row.type,
    title: row.title,
    description: row.description,
    ...(row.resource ? { resource: row.resource } : {}),
    tags: JSON.parse(row.tags_json) as string[],
    aliases: JSON.parse(row.aliases_json) as string[],
    relations: JSON.parse(row.relations_json) as KnowledgeRelation[],
    sources: JSON.parse(row.sources_json) as KnowledgeSource[],
    ...(generated ? { generated } : {}),
    verified: JSON.parse(row.verified_json) as TrustEvent[],
    status: row.status,
    ...(row.stale_after ? { staleAfter: row.stale_after } : {}),
    body: row.body,
    extensions: JSON.parse(row.extensions_json) as Record<string, unknown>,
    revision: row.revision,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** SHA-256 of a concept's canonical OKF serialisation. */
export function conceptContentHash(concept: KnowledgeConcept): string {
  return createHash('sha256').update(serializeConcept(concept)).digest('hex');
}

/**
 * Full-text query over the words of `query`, each matched as a prefix and
 * quoted so user text can never inject FTS5 syntax. Null when no words.
 */
export function toFtsQuery(query: string): string | null {
  const terms = searchTerms(query);
  return terms.length === 0 ? null : terms.map((term) => `"${term}"*`).join(' OR ');
}

/** Distinct search terms of a query, in order, at most {@link MAX_QUERY_TERMS}. */
export function searchTerms(query: string): string[] {
  return [...new Set(searchTokens(query))].slice(0, MAX_QUERY_TERMS);
}

/**
 * BM25F relevance of one concept's fields to `terms`, where `documentFrequency`
 * counts the organization's concepts matching each term and `corpusSize` its
 * concept count. Every term is a prefix match, as in the FTS query. IDF uses
 * the always-positive form so a term most concepts share still ranks naming
 * above mentioning. Concepts are short by design, so length is not normalised.
 */
export function relevance(
  terms: readonly string[],
  fields: Readonly<Record<SearchField, string>>,
  documentFrequency: ReadonlyMap<string, number>,
  corpusSize: number,
): number {
  const fieldTokens = SEARCH_FIELDS.map((field) => [FIELD_WEIGHTS[field], searchTokens(fields[field])] as const);
  let score = 0;
  for (const term of terms) {
    const weightedFrequency = fieldTokens.reduce(
      (sum, [weight, words]) => sum + weight * words.filter((word) => word.startsWith(term)).length, 0);
    if (weightedFrequency === 0) continue;
    const frequency = documentFrequency.get(term) ?? 0;
    const idf = Math.log(1 + (corpusSize - frequency + 0.5) / (frequency + 0.5));
    score += idf * (weightedFrequency * (BM25_K1 + 1)) / (weightedFrequency + BM25_K1);
  }
  return score;
}

/** Options for {@link KnowledgeRepo.save}. */
export interface SaveConceptOptions {
  action: KnowledgeAction;
  actor: string;
  /** When set, the save fails unless the concept is at this revision (0 means "must not exist"). */
  expectedRevision?: number;
}

/** Persists organization knowledge concepts, their search index and change log. */
export class KnowledgeRepo {
  /** The chunks of the organization's concepts, rewritten with every save. */
  readonly chunks: KnowledgeChunkStore;

  constructor(private readonly db: Database.Database) {
    this.chunks = new KnowledgeChunkStore(db);
  }

  /** One concept, or null when the organization has none with this ID. */
  get(organizationId: string, conceptId: string): StoredConcept | null {
    const row = this.db
      .prepare('SELECT * FROM knowledge_concepts WHERE organization_id = ? AND concept_id = ?')
      .get(organizationId, conceptId) as ConceptRow | undefined;
    return row ? toConcept(row) : null;
  }

  /** Every concept of an organization, ordered by ID; bounded by {@link MAX_CONCEPTS_PER_ORG}. */
  list(organizationId: string): StoredConcept[] {
    const rows = this.db
      .prepare('SELECT * FROM knowledge_concepts WHERE organization_id = ? ORDER BY concept_id LIMIT ?')
      .all(organizationId, MAX_CONCEPTS_PER_ORG) as ConceptRow[];
    return rows.map(toConcept);
  }

  /** Number of concepts an organization holds. */
  count(organizationId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM knowledge_concepts WHERE organization_id = ?')
      .get(organizationId) as { n: number };
    return row.n;
  }

  /**
   * Insert or replace a concept, bump its revision and log the change, in
   * one transaction. The content hash is recomputed from the stored fields.
   */
  save(organizationId: string, concept: KnowledgeConcept, options: SaveConceptOptions): StoredConcept {
    const write = this.db.transaction((): StoredConcept => {
      const current = this.get(organizationId, concept.id);
      if (options.expectedRevision !== undefined && (current?.revision ?? 0) !== options.expectedRevision) {
        throw new KnowledgeRevisionConflictError(concept.id, current?.revision ?? null);
      }
      if (!current && this.count(organizationId) >= MAX_CONCEPTS_PER_ORG) {
        throw new Error(`an organization may hold at most ${MAX_CONCEPTS_PER_ORG} concepts`);
      }
      const revision = (current?.revision ?? 0) + 1;
      const values = {
        organization_id: organizationId,
        concept_id: concept.id,
        type: concept.type,
        title: concept.title,
        description: concept.description,
        resource: concept.resource ?? null,
        tags_json: JSON.stringify(concept.tags),
        aliases_json: JSON.stringify(concept.aliases),
        relations_json: JSON.stringify(concept.relations),
        sources_json: JSON.stringify(concept.sources),
        generated_json: concept.generated ? JSON.stringify(concept.generated) : null,
        verified_json: JSON.stringify(concept.verified),
        status: concept.status,
        stale_after: concept.staleAfter ?? null,
        body: concept.body,
        extensions_json: JSON.stringify(concept.extensions),
        content_hash: conceptContentHash(concept),
        revision,
      };
      if (current) {
        this.db.prepare(`UPDATE knowledge_concepts SET
            type = @type, title = @title, description = @description, resource = @resource,
            tags_json = @tags_json, aliases_json = @aliases_json, relations_json = @relations_json,
            sources_json = @sources_json, generated_json = @generated_json, verified_json = @verified_json,
            status = @status, stale_after = @stale_after, body = @body, extensions_json = @extensions_json,
            content_hash = @content_hash, revision = @revision, updated_at = ${SQL_NOW}
          WHERE organization_id = @organization_id AND concept_id = @concept_id`).run(values);
      } else {
        this.db.prepare(`INSERT INTO knowledge_concepts (
            organization_id, concept_id, type, title, description, resource, tags_json, aliases_json,
            relations_json, sources_json, generated_json, verified_json, status, stale_after, body,
            extensions_json, content_hash, revision, created_at, updated_at)
          VALUES (@organization_id, @concept_id, @type, @title, @description, @resource, @tags_json, @aliases_json,
            @relations_json, @sources_json, @generated_json, @verified_json, @status, @stale_after, @body,
            @extensions_json, @content_hash, @revision, ${SQL_NOW}, ${SQL_NOW})`).run(values);
      }
      this.db.prepare(`INSERT INTO knowledge_log (organization_id, concept_id, action, actor, revision, created_at)
        VALUES (?, ?, ?, ?, ?, ${SQL_NOW})`).run(organizationId, concept.id, options.action, options.actor, revision);
      this.chunks.replace(organizationId, concept);
      const saved = this.get(organizationId, concept.id);
      if (!saved) throw new Error(`concept ${concept.id} vanished during save`);
      return saved;
    });
    return write.immediate();
  }

  /**
   * Save several concepts atomically: either every write applies or none
   * does. Each write may name the revision it expects, as in {@link save}.
   */
  saveMany(
    organizationId: string,
    writes: ReadonlyArray<{ concept: KnowledgeConcept; expectedRevision?: number }>,
    options: Omit<SaveConceptOptions, 'expectedRevision'>,
  ): StoredConcept[] {
    const write = this.db.transaction(() => writes.map(({ concept, expectedRevision }) =>
      this.save(organizationId, concept, { ...options, ...(expectedRevision !== undefined ? { expectedRevision } : {}) })));
    return write.immediate();
  }

  /**
   * Full-text matches for `query`, best first. Empty when the query has no
   * words. Scoring uses this organization's concepts only, so no other
   * tenant's knowledge shifts the ranking.
   */
  search(organizationId: string, query: string, limit: number): KnowledgeMatch[] {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    const matching = this.db.prepare(
      'SELECT count(*) AS n FROM knowledge_fts WHERE knowledge_fts MATCH ? AND organization_id = ?');
    const documentFrequency = new Map(terms.map((term) => {
      const row = matching.get(`"${term}"*`, organizationId) as { n: number };
      return [term, row.n] as const;
    }));
    const rows = this.db.prepare(`SELECT concept_id, title, aliases, tags, description, body
        FROM knowledge_fts WHERE knowledge_fts MATCH ? AND organization_id = ?
        ORDER BY bm25(knowledge_fts, ${CANDIDATE_BM25_WEIGHTS}), concept_id LIMIT ?`)
      .all(toFtsQuery(query), organizationId, MAX_SEARCH_CANDIDATES) as Array<Record<SearchField, string> & { concept_id: string }>;
    const corpusSize = this.count(organizationId);
    return rows
      .map((row) => ({ conceptId: row.concept_id, score: relevance(terms, row, documentFrequency, corpusSize) }))
      .sort((a, b) => b.score - a.score || a.conceptId.localeCompare(b.conceptId))
      .slice(0, limit);
  }

  /** The newest log entries of an organization, newest first. */
  log(organizationId: string, limit: number): KnowledgeLogEntry[] {
    const rows = this.db.prepare(`SELECT concept_id, action, actor, revision, created_at FROM knowledge_log
        WHERE organization_id = ? ORDER BY id DESC LIMIT ?`).all(organizationId, limit) as Array<{
      concept_id: string; action: KnowledgeAction; actor: string; revision: number; created_at: string;
    }>;
    return rows.map((row) => ({
      conceptId: row.concept_id,
      action: row.action,
      actor: row.actor,
      revision: row.revision,
      createdAt: row.created_at,
    }));
  }
}
