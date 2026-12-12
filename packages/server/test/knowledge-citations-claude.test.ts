import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ConceptIdSchema, KnowledgeConceptInputSchema } from '@promptsheon/shared';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { answerWithCitations, checkFaithfulness, type CitedAnswer, type CitedClaim } from '../src/agents/knowledge/cited-answer.js';
import { RETRIEVAL_MAX_TOKENS } from '../src/agents/knowledge/contextualizer.js';
import { KnowledgeRetriever } from '../src/agents/knowledge/retriever.js';
import { strandsJudgeTransport, strandsStructuredTransport } from '../src/evaluation/judge.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { claudeModel, startClaude } from './helpers/claude.js';
import { buildTestDb } from './helpers/db.js';

const GoldenSchema = z.object({
  concepts: z.array(z.object({ id: ConceptIdSchema, title: z.string(), description: z.string(), body: z.string() })),
  queries: z.array(z.object({ id: z.string(), query: z.string(), relevant: z.array(ConceptIdSchema) })),
});
const golden = GoldenSchema.parse(JSON.parse(readFileSync(new URL('../evals/retrieval-golden.json', import.meta.url), 'utf8')));
const ORG = 'org-fernhill';
/** Every fifth golden question: twelve or so answers, enough to plant in without recording the whole set. */
const QUESTIONS = golden.queries.filter((_, index) => index % 5 === 0).slice(0, 12);
/** Least share of claims Claude's own answers must get right on their own. */
const GENUINE_FAITHFUL_FLOOR = 0.8;
/** Least share of claims paired with quotes that do not bear them out that the judge must catch. */
const UNSUPPORTED_CAUGHT_FLOOR = 0.8;

/** A copy of `quote` with one word changed, so it is no longer in its source. */
function altered(quote: string): string {
  const words = quote.split(' ');
  const at = Math.floor(words.length / 2);
  const word = words[at] ?? '';
  words[at] = /\d/.test(word) ? '9999' : word === 'never' ? 'always' : 'never';
  return words.join(' ');
}

describe('cited answers on Claude, with planted fabrications', () => {
  let db: Database.Database;
  let replay: ClaudeReplay;
  beforeEach(async () => {
    db = buildTestDb();
    replay = await startClaude('knowledge-citations');
  });
  afterEach(async () => {
    await replay.close();
    db.close();
  });

  it('keeps genuine answers within their sources and catches every planted made-up citation', { timeout: 1_800_000 }, async () => {
    const repo = new KnowledgeRepo(db);
    const knowledge = new KnowledgeService({ repo, now: () => new Date('2026-12-12T00:00:00Z') });
    for (const concept of golden.concepts) knowledge.author(ORG, KnowledgeConceptInputSchema.parse({ type: 'Document', ...concept }), 'human:golden');
    const models = () => claudeModel(replay, RETRIEVAL_MAX_TOKENS);
    const retriever = new KnowledgeRetriever(repo.chunks, strandsJudgeTransport(models));
    const transport = strandsStructuredTransport(models, 'cited answer');

    const answers: CitedAnswer[] = [];
    for (const question of QUESTIONS) {
      answers.push(await answerWithCitations(question.query, await retriever.retrieve(ORG, question.query, { strategy: 'bm25', k: 5 }), transport));
    }
    const answered = answers.filter((answer) => !answer.unanswerable);
    expect(answered.length).toBeGreaterThanOrEqual(QUESTIONS.length - 2);
    const claims = answered.flatMap((answer) => answer.claims);
    const flawedClaims = answered.reduce((sum, answer) => sum + new Set(answer.faithfulness.problems.map((problem) => problem.claim)).size, 0);
    expect(answered.every((answer) => answer.faithfulness.supportChecked)).toBe(true);
    expect(1 - flawedClaims / claims.length).toBeGreaterThanOrEqual(GENUINE_FAITHFUL_FLOOR);

    // Plants in answers whose own citations were sound.
    const sound = answered.filter((answer) => answer.faithfulness.faithful && answer.claims.length > 0);
    expect(sound.length).toBeGreaterThanOrEqual(5);
    let planted = 0;
    let caught = 0;
    let fabricated = 0;
    for (const [index, answer] of sound.entries()) {
      const [first] = answer.claims as [CitedClaim, ...CitedClaim[]];
      const [citation] = first.citations as [CitedClaim['citations'][number]];
      const sources = answer.retrieval.chunks;

      // An invented source and a doctored quote: caught without any model.
      const invented = await checkFaithfulness([{ ...first, citations: [{ citationId: 'policies/made-up#0', quote: citation.quote }] }], sources, transport);
      const doctored = await checkFaithfulness([{ ...first, citations: [{ ...citation, quote: altered(citation.quote) }] }], sources, transport);
      expect(invented.problems).toEqual([{ claim: 0, kind: 'unknown-source', citationId: 'policies/made-up#0' }]);
      expect(doctored.problems).toEqual([{ claim: 0, kind: 'misquote', citationId: citation.citationId }]);
      fabricated += 2;

      // A claim from another answer, propped up with this answer's genuine quotes: only the judge can catch it.
      const other = sound[(index + 1) % sound.length]!;
      if (other === answer) continue;
      const borrowed = await checkFaithfulness([{ text: other.claims[0]!.text, citations: first.citations }], sources, transport);
      planted += 1;
      if (borrowed.problems.some((problem) => problem.kind === 'unsupported')) caught += 1;
    }
    expect(planted).toBeGreaterThanOrEqual(5);
    expect(caught / planted).toBeGreaterThanOrEqual(UNSUPPORTED_CAUGHT_FLOOR);
    await expect([
      '# Cited answers on the golden set',
      '',
      `Claude answered ${QUESTIONS.length} golden questions from BM25-retrieved sections; ${answered.length} were answered, ${QUESTIONS.length - answered.length} judged unanswerable from what was retrieved.`,
      '',
      '| Measure | Result |',
      '| --- | --- |',
      `| Claims whose citations passed every check | ${claims.length - flawedClaims}/${claims.length} |`,
      `| Answers with every claim sound | ${sound.length}/${answered.length} |`,
      `| Planted invented sources and doctored quotes caught (no model) | ${fabricated}/${fabricated} |`,
      `| Planted claims propped up by another answer's genuine quotes caught (judge) | ${caught}/${planted} |`,
      '',
    ].join('\n')).toMatchFileSnapshot('../evals/results/citations.md');
  });
});
