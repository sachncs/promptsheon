import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { IntentSpec } from '@promptsheon/shared';
import { wilsonInterval } from '../src/analysis/significance.js';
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

/** The splits of the benchmark, in the order they are reported. */
const SPLITS = ['dev', 'heldout'] as const satisfies ReadonlyArray<BenchmarkCase['split']>;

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

/** How many of a request's labelled topics a round mentions. */
interface TopicRecall {
  hits: number;
  total: number;
  score: number;
  missed: string[];
}

/** Share of `topics` mentioned (case-insensitively) somewhere in `texts`, and the topics missed. */
function topicRecall(topics: readonly z.infer<typeof Topic>[], texts: readonly string[]): TopicRecall {
  const haystack = texts.map((text) => text.toLowerCase());
  const missed = topics.filter((topic) => !topic.anyOf.some((word) => haystack.some((text) => text.includes(word.toLowerCase())))).map((topic) => topic.topic);
  return { hits: topics.length - missed.length, total: topics.length, score: (topics.length - missed.length) / topics.length, missed };
}

const assumptionTexts = (round: ElicitationRound): string[] => [
  ...round.spec.assumptions.map((assumption) => assumption.statement),
  ...round.questions.map((question) => question.question),
];
const criteriaTexts = (spec: IntentSpec): string[] => spec.criteria.map((criterion) => `${criterion.given} ${criterion.when} ${criterion.then}`);
const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** One request's first round, scored against its labels. */
interface Scored {
  id: string;
  split: BenchmarkCase['split'];
  recall: TopicRecall;
  coverage: TopicRecall;
  /** The same assumption topics scored against another request's round of the split. */
  control: TopicRecall;
}

/** How much of a held-out request's criteria coverage a round on its restatement alone keeps. */
interface Retained {
  id: string;
  original: TopicRecall;
  roundTrip: TopicRecall;
  retention: number;
}

interface Measurement {
  scored: Scored[];
  retained: Retained[];
}

describe('intent benchmark', () => {
  let db: Database.Database;
  let replay: ClaudeReplay;
  let agent: IntentElicitationAgent;
  let measurement: Promise<Measurement> | undefined;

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

  /** Elicits every request once, and each held-out restatement once; every test reads the same run. */
  function measure(): Promise<Measurement> {
    measurement ??= (async () => {
      const rounds = new Map<string, ElicitationRound>();
      for (const benchmarkCase of CASES) rounds.set(benchmarkCase.id, await agent.elicit('org-bench', benchmarkCase.request));
      const roundOf = (id: string): ElicitationRound => {
        const round = rounds.get(id);
        if (!round) throw new Error(`missing round for ${id}`);
        return round;
      };
      const scored: Scored[] = [];
      for (const split of SPLITS) {
        const cases = CASES.filter((candidate) => candidate.split === split);
        cases.forEach((benchmarkCase, index) => {
          const round = roundOf(benchmarkCase.id);
          // Control: the same topics scored against another request's round. Specific
          // keywords score low there; generic ones would make the benchmark meaningless.
          const other = roundOf(cases[(index + 1) % cases.length]?.id ?? benchmarkCase.id);
          scored.push({
            id: benchmarkCase.id,
            split,
            recall: topicRecall(benchmarkCase.assumptions, assumptionTexts(round)),
            coverage: topicRecall(benchmarkCase.criteria, criteriaTexts(round.spec)),
            control: topicRecall(benchmarkCase.assumptions, assumptionTexts(other)),
          });
        });
      }
      const retained: Retained[] = [];
      for (const benchmarkCase of CASES.filter((candidate) => candidate.split === 'heldout')) {
        const first = roundOf(benchmarkCase.id);
        const again = await agent.elicit('org-bench', first.restatement);
        const original = topicRecall(benchmarkCase.criteria, criteriaTexts(first.spec));
        const roundTrip = topicRecall(benchmarkCase.criteria, criteriaTexts(again.spec));
        retained.push({ id: benchmarkCase.id, original, roundTrip, retention: original.score === 0 ? 1 : Math.min(1, roundTrip.score / original.score) });
      }
      return { scored, retained };
    })();
    return measurement;
  }

  it('scores keyword topics case-insensitively and names the ones missed', () => {
    const topics = [{ topic: 'tone', anyOf: ['tone', 'voice'] }, { topic: 'owner', anyOf: ['owner'] }];
    expect(topicRecall(topics, ['Use a friendly VOICE.'])).toEqual({ hits: 1, total: 2, score: 0.5, missed: ['owner'] });
  });

  it('has dev and held-out requests with unique ids', () => {
    expect(new Set(CASES.map((benchmarkCase) => benchmarkCase.id)).size).toBe(CASES.length);
    expect(CASES.some((benchmarkCase) => benchmarkCase.split === 'dev')).toBe(true);
    expect(CASES.some((benchmarkCase) => benchmarkCase.split === 'heldout')).toBe(true);
  });

  it.each(SPLITS)('surfaces the ambiguities and pins down the behaviours of %s requests', async (split) => {
    const scored = (await measure()).scored.filter((entry) => entry.split === split);
    const report = JSON.stringify(scored);
    const recall = mean(scored.map((entry) => entry.recall.score));
    expect(recall, `assumption recall: ${report}`).toBeGreaterThanOrEqual(MIN_ASSUMPTION_RECALL);
    expect(mean(scored.map((entry) => entry.coverage.score)), `criteria coverage: ${report}`).toBeGreaterThanOrEqual(MIN_CRITERIA_COVERAGE);
    expect(mean(scored.map((entry) => entry.control.score)), `control recall: ${report}`).toBeLessThanOrEqual(recall - MIN_CONTROL_GAP);
  });

  it('leads back from a held-out request\'s restatement alone to the same behaviours', async () => {
    const { retained } = await measure();
    expect(mean(retained.map((entry) => entry.retention)), JSON.stringify(retained)).toBeGreaterThanOrEqual(MIN_ROUND_TRIP_RETENTION);
  });

  it('writes the results of the run to evals/results/intent-benchmark.md', async () => {
    await expect(renderReport(await measure())).toMatchFileSnapshot('../evals/results/intent-benchmark.md');
  });
});

/** A count as `hits/total = rate (low–high)`, with its 95% Wilson interval. */
function formatRate(hits: number, total: number): string {
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
  const [low, high] = wilsonInterval(hits, total);
  return `${hits}/${total} = ${percent(total === 0 ? 0 : hits / total)} (${percent(low)}–${percent(high)})`;
}

/** Pools the topics of `entries` into one count. */
function pooled(entries: readonly TopicRecall[]): string {
  return formatRate(sum(entries.map((entry) => entry.hits)), sum(entries.map((entry) => entry.total)));
}

function renderReport({ scored, retained }: Measurement): string {
  const splitName = (split: BenchmarkCase['split']) => (split === 'dev' ? 'dev' : 'held-out');
  const summary = SPLITS.map((split) => {
    const entries = scored.filter((entry) => entry.split === split);
    return `| ${splitName(split)} | ${entries.length} | ${pooled(entries.map((entry) => entry.recall))} | ${pooled(entries.map((entry) => entry.coverage))} | ${pooled(entries.map((entry) => entry.control))} |`;
  });
  const missedOf = (entry: Scored) => [...entry.recall.missed.map((topic) => `assumption: ${topic}`), ...entry.coverage.missed.map((topic) => `criterion: ${topic}`)].join('; ') || '-';
  const rows = scored.map((entry) =>
    `| ${entry.id} | ${splitName(entry.split)} | ${entry.recall.hits}/${entry.recall.total} | ${entry.coverage.hits}/${entry.coverage.total} | ${entry.control.hits}/${entry.control.total} | ${missedOf(entry)} |`);
  const roundTripRows = retained.map((entry) =>
    `| ${entry.id} | ${entry.original.hits}/${entry.original.total} | ${entry.roundTrip.hits}/${entry.roundTrip.total} | ${(entry.retention * 100).toFixed(0)}% | ${entry.roundTrip.missed.join('; ') || '-'} |`);
  const misses = scored.filter((entry) => entry.recall.missed.length + entry.coverage.missed.length > 0);
  return [
    '# Intent elicitation benchmark',
    '',
    `${CASES.length} requests for an agent (\`evals/intent-benchmark.json\`), ${scored.filter((entry) => entry.split === 'dev').length} dev and ${scored.filter((entry) => entry.split === 'heldout').length} held out, each labelled with the ambiguities a good first round must surface (assumptions) and the behaviours its acceptance criteria must pin down. The intent elicitation agent answers each request once on recorded Claude (\`${CLAUDE_MODEL_ID}\`). A topic counts as surfaced when one of its keywords appears, case-insensitively, in the round's assumptions or questions; as pinned down when one appears in a criterion's given, when or then. Scores are keyword matches, so they are deterministic on the recorded rounds.`,
    '',
    'The control scores each request\'s assumption topics against the round of the next request of its split: it stays low only when the keywords are specific to their request. Rates pool every labelled topic of a split, with 95% Wilson score intervals; topics of one request are not independent trials, so the intervals understate the uncertainty.',
    '',
    '| Split | Requests | Assumptions surfaced | Criteria pinned down | Control (another request\'s round) |',
    '| --- | --- | --- | --- | --- |',
    ...summary,
    '',
    '| Request | Split | Assumptions | Criteria | Control | Missed topics |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## Round trip from the restatement',
    '',
    'Each held-out round\'s restatement is elicited again on its own, with the original request withheld; retention is the share of the criteria topics the original round pinned down that the restated round still pins down.',
    '',
    `Mean retention: ${(mean(retained.map((entry) => entry.retention)) * 100).toFixed(1)}%. Criteria pinned down from the restatement alone: ${pooled(retained.map((entry) => entry.roundTrip))}.`,
    '',
    '| Request | Criteria (original) | Criteria (restatement) | Retention | Missed after the round trip |',
    '| --- | --- | --- | --- | --- |',
    ...roundTripRows,
    '',
    misses.length === 0
      ? 'Every labelled topic of every request was surfaced or pinned down.'
      : `Missed: ${misses.map((entry) => `${entry.id} (${[...entry.recall.missed, ...entry.coverage.missed].join(', ')})`).join('; ')}.`,
    '',
  ].join('\n');
}
