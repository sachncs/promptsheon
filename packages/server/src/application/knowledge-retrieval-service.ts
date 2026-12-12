import Database from 'better-sqlite3';
import type { KnowledgeConcept } from '@promptsheon/shared';
import { answerWithCitations, type CitedAnswer } from '../agents/knowledge/cited-answer.js';
import { KnowledgeContextualizer, type ContextualizeResult } from '../agents/knowledge/contextualizer.js';
import { KnowledgeRetriever, type Retrieval, type RetrievalStrategy } from '../agents/knowledge/retriever.js';
import { runMigrations } from '../db/migrate.js';
import type { JudgeTransport, StructuredTransport } from '../evaluation/judge.js';
import type { Benchmark } from '../evaluation/beir.js';
import { evaluateRetrieval, type GoldenQuery, type RetrievalEvaluation } from '../evaluation/retrieval-evaluation.js';
import { KnowledgeRepo } from '../repos/knowledge.js';
import type { KnowledgeChunkStore } from '../repos/knowledge-chunks.js';

/** Organization a benchmark's scratch knowledge is stored under. */
const BENCHMARK_ORGANIZATION = 'benchmark';
/** Most chunks contextualized in one pass of a benchmark's corpus. */
const BENCHMARK_CONTEXT_CHUNKS = 5_000;

/** Raised when an operation that needs Claude is asked of a deployment that cannot reach it. */
export class ClaudeUnavailableError extends Error {
  constructor(what: string) {
    super(`${what} need Claude, which this deployment cannot reach`);
    this.name = 'ClaudeUnavailableError';
  }
}

/** The two ways retrieval talks to Claude: free text, and replies held to a schema. */
export interface RetrievalTransports {
  text: JudgeTransport;
  structured: StructuredTransport;
}

/** Dependencies of {@link KnowledgeRetrievalService}. */
export interface KnowledgeRetrievalDeps {
  chunks: KnowledgeChunkStore;
  /** Transports to Claude for an organization's retrieval calls, billed to it; undefined when Claude is unavailable. */
  claudeFor: (organizationId: string) => RetrievalTransports | undefined;
  /** Who wrote a chunk context, recorded with it. */
  producer: string;
  now?: () => Date;
}

/**
 * Retrieval over organization knowledge: answering questions, writing the
 * chunk contexts contextual retrieval needs, and measuring retrieval on a
 * golden set or an imported benchmark. Every Claude call is billed to the
 * organization asking.
 */
export class KnowledgeRetrievalService {
  constructor(private readonly deps: KnowledgeRetrievalDeps) {}

  private transportFor(organizationId: string): JudgeTransport | undefined {
    return this.deps.claudeFor(organizationId)?.text;
  }

  retrieve(organizationId: string, query: string, options: { strategy: RetrievalStrategy; k: number; includeDrafts?: boolean }): Promise<Retrieval> {
    return new KnowledgeRetriever(this.deps.chunks, this.transportFor(organizationId)).retrieve(organizationId, query, options);
  }

  /**
   * Writes contexts for up to `limit` chunks that have none.
   *
   * @throws CostCapExceededError when the spend caps refuse a call
   * @throws Error when Claude is unavailable to this organization
   */
  contextualize(organizationId: string, limit: number): Promise<ContextualizeResult> {
    const transport = this.transportFor(organizationId);
    if (!transport) throw new ClaudeUnavailableError('chunk contexts');
    return new KnowledgeContextualizer(this.deps.chunks, transport, this.deps.producer).contextualize(organizationId, limit);
  }

  /**
   * Answers a question from the organization's knowledge, every claim citing
   * the retrieved sections it rests on, with the citations checked.
   *
   * @throws ClaudeUnavailableError when Claude is unavailable to this organization
   * @throws CostCapExceededError when the spend caps refuse a call
   */
  async answer(organizationId: string, question: string, options: { strategy: RetrievalStrategy; k: number }): Promise<CitedAnswer> {
    const claude = this.deps.claudeFor(organizationId);
    if (!claude) throw new ClaudeUnavailableError('cited answers');
    const retrieval = await new KnowledgeRetriever(this.deps.chunks, claude.text).retrieve(organizationId, question, options);
    return answerWithCitations(question, retrieval, claude.structured);
  }

  /** Scores each strategy on the organization's own knowledge against a golden set. */
  evaluate(organizationId: string, queries: readonly GoldenQuery[], options: { strategies: readonly RetrievalStrategy[]; k: number }): Promise<RetrievalEvaluation> {
    const retriever = new KnowledgeRetriever(this.deps.chunks, this.transportFor(organizationId));
    return evaluateRetrieval((query, strategy, k) => retriever.retrieve(organizationId, query, { strategy, k }), queries, options);
  }

  /**
   * Indexes a benchmark's documents in a scratch database of their own,
   * never in the organization's knowledge, contextualizes their chunks and
   * scores each strategy against the benchmark's judgements. Calls are
   * billed to the organization running it. The scratch database is closed
   * however the run ends.
   */
  async benchmark(organizationId: string, benchmark: Benchmark, options: { strategies: readonly RetrievalStrategy[]; k: number }): Promise<RetrievalEvaluation & { contexts: ContextualizeResult }> {
    const transport = this.transportFor(organizationId);
    const scratch = new Database(':memory:');
    try {
      await runMigrations(scratch);
      const repo = new KnowledgeRepo(scratch);
      const at = (this.deps.now?.() ?? new Date()).toISOString();
      const concepts: KnowledgeConcept[] = benchmark.documents.map((document) => ({
        id: document.id,
        type: 'Document',
        title: document.title,
        description: '',
        tags: [],
        aliases: [],
        relations: [],
        sources: [],
        generated: { by: 'benchmark', at },
        verified: [],
        status: 'stable',
        body: document.body,
        extensions: {},
      }));
      repo.saveMany(BENCHMARK_ORGANIZATION, concepts.map((concept) => ({ concept })), { action: 'import', actor: 'benchmark' });
      const contexts = transport && options.strategies.some((strategy) => strategy !== 'bm25')
        ? await new KnowledgeContextualizer(repo.chunks, transport, this.deps.producer).contextualize(BENCHMARK_ORGANIZATION, BENCHMARK_CONTEXT_CHUNKS)
        : { written: 0, skipped: 0, failed: 0 };
      const retriever = new KnowledgeRetriever(repo.chunks, transport);
      const evaluation = await evaluateRetrieval((query, strategy, k) => retriever.retrieve(BENCHMARK_ORGANIZATION, query, { strategy, k }), benchmark.queries, options);
      return { ...evaluation, contexts };
    } finally {
      scratch.close();
    }
  }
}
