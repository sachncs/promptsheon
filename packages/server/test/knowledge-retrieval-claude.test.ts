import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ConceptIdSchema, KnowledgeConceptInputSchema } from '@promptsheon/shared';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { KnowledgeRetrievalService } from '../src/application/knowledge-retrieval-service.js';
import { RETRIEVAL_MAX_TOKENS } from '../src/agents/knowledge/contextualizer.js';
import { RETRIEVAL_STRATEGIES } from '../src/agents/knowledge/retriever.js';
import { strandsJudgeTransport, strandsStructuredTransport } from '../src/evaluation/judge.js';
import { renderRetrievalEvaluation } from '../src/evaluation/retrieval-evaluation.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { claudeModel, startClaude } from './helpers/claude.js';
import { buildTestDb } from './helpers/db.js';

const GoldenSchema = z.strictObject({
  concepts: z.array(z.strictObject({ id: ConceptIdSchema, title: z.string(), description: z.string(), body: z.string() })).min(1),
  queries: z.array(z.strictObject({ id: z.string(), query: z.string().min(1), relevant: z.array(ConceptIdSchema).min(1) })).min(1),
});
const golden = GoldenSchema.parse(JSON.parse(readFileSync(new URL('../evals/retrieval-golden.json', import.meta.url), 'utf8')));
const ORG = 'org-fernhill';
const K = 5;

describe('retrieval on Claude against plain BM25, on the golden set', () => {
  let db: Database.Database;
  let replay: ClaudeReplay;
  beforeEach(async () => {
    db = buildTestDb();
    replay = await startClaude('knowledge-retrieval');
  });
  afterEach(async () => {
    await replay.close();
    db.close();
  });

  it('beats BM25 with recall intervals that do not overlap, and its report is the committed one', { timeout: 1_800_000 }, async () => {
    const repo = new KnowledgeRepo(db);
    const knowledge = new KnowledgeService({ repo, now: () => new Date('2026-12-12T00:00:00Z') });
    for (const concept of golden.concepts) {
      knowledge.author(ORG, KnowledgeConceptInputSchema.parse({ type: 'Document', ...concept }), 'human:golden');
    }
    for (const query of golden.queries) {
      for (const id of query.relevant) expect(repo.get(ORG, id), `${query.id} names ${id}`).not.toBeNull();
    }
    const models = () => claudeModel(replay, RETRIEVAL_MAX_TOKENS);
    const claude = { text: strandsJudgeTransport(models), structured: strandsStructuredTransport(models, 'cited answer') };
    const retrieval = new KnowledgeRetrievalService({ chunks: repo.chunks, claudeFor: () => claude, producer: 'claude-test' });

    const contexts = await retrieval.contextualize(ORG, 10_000);
    expect(contexts.failed).toBe(0);
    expect(repo.chunks.uncontextualized(ORG, 10)).toEqual([]);

    const evaluation = await retrieval.evaluate(ORG, golden.queries, { strategies: RETRIEVAL_STRATEGIES, k: K });
    expect(evaluation.strategies.map((score) => score.degraded)).toEqual([0, 0, 0]);
    const full = evaluation.comparisons.find((comparison) => comparison.strategy === 'full');
    expect(full?.recallGain.interval[0]).toBeGreaterThan(0);
    expect(full?.separated).toBe(true);
    await expect(renderRetrievalEvaluation(evaluation, `Retrieval on the golden set (${golden.concepts.length} concepts)`))
      .toMatchFileSnapshot('../evals/results/retrieval-golden.md');
  });
});
