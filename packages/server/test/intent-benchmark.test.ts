import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { IntentSpec } from '@promptsheon/shared';
import { ELICITATION_MAX_OUTPUT_TOKENS, IntentElicitationAgent, type ElicitationRound } from '../src/agents/intent/elicitation.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

/**
 * The intent benchmark: requests labelled with the ambiguities a good first
 * round must surface and the behaviours its criteria must pin down. Scores
 * are keyword matches, so they are deterministic on recorded Claude.
 */
const Topic = z.strictObject({ topic: z.string().min(1), anyOf: z.array(z.string().min(1)).min(1) });
const BenchmarkSchema = z.array(z.strictObject({
  id: z.string().regex(/^intent-\d{2}$/),
  split: z.enum(['dev', 'heldout']),
  request: z.string().min(1),
  assumptions: z.array(Topic).min(1),
  criteria: z.array(Topic).min(1),
}));
type BenchmarkCase = z.infer<typeof BenchmarkSchema>[number];

const CASES = BenchmarkSchema.parse(JSON.parse(readFileSync(new URL('../evals/intent-benchmark.json', import.meta.url), 'utf8')));

/**
 * Lowest acceptable means, set just under what the recorded rounds score so a
 * prompt or model change that loses ground fails here. Raise them as the
 * elicitation improves; lowering one needs a reason in the commit.
 */
const MIN_ASSUMPTION_RECALL = 0.85;
const MIN_CRITERIA_COVERAGE = 0.75;
/** How far a request's own recall must exceed the recall of its topics against another request's round. */
const MIN_CONTROL_GAP = 0.6;
/** A restatement alone must lead back to at least this share of the criteria the request led to. */
const MIN_ROUND_TRIP_RETENTION = 0.9;

/** Share of `topics` mentioned (case-insensitively) somewhere in `texts`, and the topics missed. */
function topicRecall(topics: readonly z.infer<typeof Topic>[], texts: readonly string[]): { score: number; missed: string[] } {
  const haystack = texts.map((text) => text.toLowerCase());
  const missed = topics.filter((topic) => !topic.anyOf.some((word) => haystack.some((text) => text.includes(word.toLowerCase())))).map((topic) => topic.topic);
  return { score: (topics.length - missed.length) / topics.length, missed };
}

const assumptionTexts = (round: ElicitationRound): string[] => [
  ...round.spec.assumptions.map((assumption) => assumption.statement),
  ...round.questions.map((question) => question.question),
];
const criteriaTexts = (spec: IntentSpec): string[] => spec.criteria.map((criterion) => `${criterion.given} ${criterion.when} ${criterion.then}`);
const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;

describe('intent benchmark', () => {
  let db: Database.Database;
  let replay: ClaudeReplay;
  let agent: IntentElicitationAgent;

  beforeAll(async () => {
    replay = await startClaude('intent-benchmark');
    db = buildTestDb();
    agent = new IntentElicitationAgent(buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID }), {
      modelFactory: () => claudeModel(replay, ELICITATION_MAX_OUTPUT_TOKENS),
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 5, capabilityDailyUsd: 5, ledger: new SqliteCostLedger(db) }),
    });
  });
  afterAll(async () => {
    db.close();
    await replay.close();
  });

  it('scores keyword topics case-insensitively and names the ones missed', () => {
    const topics = [{ topic: 'tone', anyOf: ['tone', 'voice'] }, { topic: 'owner', anyOf: ['owner'] }];
    expect(topicRecall(topics, ['Use a friendly VOICE.'])).toEqual({ score: 0.5, missed: ['owner'] });
  });

  it('has dev and held-out requests with unique ids', () => {
    expect(new Set(CASES.map((benchmarkCase) => benchmarkCase.id)).size).toBe(CASES.length);
    expect(CASES.some((benchmarkCase) => benchmarkCase.split === 'dev')).toBe(true);
    expect(CASES.some((benchmarkCase) => benchmarkCase.split === 'heldout')).toBe(true);
  });

  it.each(['dev', 'heldout'] as const)('surfaces the ambiguities and pins down the behaviours of %s requests', async (split) => {
    const cases = CASES.filter((candidate: BenchmarkCase) => candidate.split === split);
    const rounds: ElicitationRound[] = [];
    for (const benchmarkCase of cases) rounds.push(await agent.elicit('org-bench', benchmarkCase.request));
    const scored = cases.map((benchmarkCase, index) => {
      const round = rounds[index];
      // Control: the same topics scored against another request's round. Specific
      // keywords score low there; generic ones would make the benchmark meaningless.
      const other = rounds[(index + 1) % rounds.length];
      if (!round || !other) throw new Error('missing round');
      return {
        id: benchmarkCase.id,
        recall: topicRecall(benchmarkCase.assumptions, assumptionTexts(round)),
        coverage: topicRecall(benchmarkCase.criteria, criteriaTexts(round.spec)),
        controlRecall: topicRecall(benchmarkCase.assumptions, assumptionTexts(other)).score,
      };
    });
    const report = JSON.stringify(scored);
    const recall = mean(scored.map((entry) => entry.recall.score));
    expect(recall, `assumption recall: ${report}`).toBeGreaterThanOrEqual(MIN_ASSUMPTION_RECALL);
    expect(mean(scored.map((entry) => entry.coverage.score)), `criteria coverage: ${report}`).toBeGreaterThanOrEqual(MIN_CRITERIA_COVERAGE);
    expect(mean(scored.map((entry) => entry.controlRecall)), `control recall: ${report}`).toBeLessThanOrEqual(recall - MIN_CONTROL_GAP);
  });

  it('leads back from a held-out request\'s restatement alone to the same behaviours', async () => {
    const retained: Array<{ id: string; original: number; roundTrip: number; retention: number }> = [];
    for (const benchmarkCase of CASES.filter((candidate) => candidate.split === 'heldout')) {
      const first = await agent.elicit('org-bench', benchmarkCase.request);
      const again = await agent.elicit('org-bench', first.restatement);
      const original = topicRecall(benchmarkCase.criteria, criteriaTexts(first.spec)).score;
      const roundTrip = topicRecall(benchmarkCase.criteria, criteriaTexts(again.spec)).score;
      retained.push({ id: benchmarkCase.id, original, roundTrip, retention: original === 0 ? 1 : Math.min(1, roundTrip / original) });
    }
    expect(mean(retained.map((entry) => entry.retention)), JSON.stringify(retained)).toBeGreaterThanOrEqual(MIN_ROUND_TRIP_RETENTION);
  });
});
