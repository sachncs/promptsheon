import { createSeededRandom, type Interval } from '../analysis/significance.js';
import type { Retrieval, RetrievalStrategy } from '../agents/knowledge/retriever.js';

/** A question with the concepts that answer it. */
export interface GoldenQuery {
  id: string;
  query: string;
  /** IDs of the concepts that contain the answer. */
  relevant: string[];
}

/** A mean over questions with its 95% bootstrap interval. */
export interface MeanWithInterval {
  mean: number;
  interval: Interval;
}

/** How one strategy did over the golden set. */
export interface StrategyScore {
  strategy: RetrievalStrategy;
  /** Share of a question's relevant concepts among the top k results, averaged. */
  recall: MeanWithInterval;
  /** Reciprocal rank of the first relevant concept, averaged. */
  mrr: MeanWithInterval;
  /** Binary-relevance nDCG over the top k concepts, averaged. */
  ndcg: MeanWithInterval;
  /** Questions on which a Claude step failed and the strategy fell back. */
  degraded: number;
}

/** A strategy against the baseline, paired by question. */
export interface StrategyComparison {
  strategy: RetrievalStrategy;
  baseline: RetrievalStrategy;
  /** Mean per-question recall gain over the baseline, with its paired 95% bootstrap interval. */
  recallGain: MeanWithInterval;
  /** Whether the strategy's recall interval lies wholly above the baseline's. */
  separated: boolean;
}

/** A retrieval evaluation: each strategy's scores and its comparison with the baseline. */
export interface RetrievalEvaluation {
  k: number;
  queries: number;
  strategies: StrategyScore[];
  comparisons: StrategyComparison[];
  /** Per-question recall by strategy, so a reader can see which questions each strategy missed. */
  perQuery: Array<{ id: string; recall: Partial<Record<RetrievalStrategy, number>> }>;
}

/** Retrieves for one question with one strategy. */
export type Retrieve = (query: string, strategy: RetrievalStrategy, k: number) => Promise<Retrieval>;

const BOOTSTRAP_SAMPLES = 2_000;
const BOOTSTRAP_SEED = 20_261_212;

/** Distinct concepts in the order their chunks were retrieved. */
function rankedConcepts(retrieval: Retrieval, k: number): string[] {
  return [...new Set(retrieval.chunks.slice(0, k).map((chunk) => chunk.conceptId))];
}

function scoreQuery(concepts: readonly string[], relevant: ReadonlySet<string>, k: number): { recall: number; mrr: number; ndcg: number } {
  const top = concepts.slice(0, k);
  const hits = top.filter((id) => relevant.has(id)).length;
  const firstRank = top.findIndex((id) => relevant.has(id));
  const dcg = top.reduce((sum, id, index) => sum + (relevant.has(id) ? 1 / Math.log2(index + 2) : 0), 0);
  const ideal = Array.from({ length: Math.min(relevant.size, k) }, (_, index) => 1 / Math.log2(index + 2)).reduce((sum, value) => sum + value, 0);
  return { recall: relevant.size === 0 ? 0 : hits / relevant.size, mrr: firstRank < 0 ? 0 : 1 / (firstRank + 1), ndcg: ideal === 0 ? 0 : dcg / ideal };
}

const mean = (values: readonly number[]) => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);

/** Mean of `values` with a percentile bootstrap 95% interval, resampling questions with a fixed seed. */
export function bootstrapMean(values: readonly number[], seed = BOOTSTRAP_SEED): MeanWithInterval {
  if (values.length === 0) return { mean: 0, interval: [0, 0] };
  const random = createSeededRandom(seed);
  const means: number[] = [];
  for (let sample = 0; sample < BOOTSTRAP_SAMPLES; sample++) {
    let sum = 0;
    for (let draw = 0; draw < values.length; draw++) sum += values[Math.floor(random() * values.length)]!;
    means.push(sum / values.length);
  }
  means.sort((left, right) => left - right);
  return { mean: mean(values), interval: [means[Math.floor(0.025 * BOOTSTRAP_SAMPLES)]!, means[Math.ceil(0.975 * BOOTSTRAP_SAMPLES) - 1]!] };
}

/**
 * Runs every question of a golden set through each strategy and scores the
 * top `k` results at the level of concepts: a question is answered by a
 * concept, whichever of its chunks was retrieved. Each strategy after the
 * first is compared with the first, the baseline, question by question.
 * Questions run one at a time, so the provider's load stays steady.
 */
export async function evaluateRetrieval(
  retrieve: Retrieve,
  queries: readonly GoldenQuery[],
  options: { strategies: readonly RetrievalStrategy[]; k: number },
): Promise<RetrievalEvaluation> {
  const perStrategy = new Map<RetrievalStrategy, { recall: number[]; mrr: number[]; ndcg: number[]; degraded: number }>();
  const perQuery: RetrievalEvaluation['perQuery'] = queries.map((query) => ({ id: query.id, recall: {} }));
  for (const strategy of options.strategies) {
    const scores = { recall: [] as number[], mrr: [] as number[], ndcg: [] as number[], degraded: 0 };
    for (const [index, query] of queries.entries()) {
      const retrieval = await retrieve(query.query, strategy, options.k);
      if (retrieval.degraded.length > 0) scores.degraded++;
      const score = scoreQuery(rankedConcepts(retrieval, options.k), new Set(query.relevant), options.k);
      scores.recall.push(score.recall);
      scores.mrr.push(score.mrr);
      scores.ndcg.push(score.ndcg);
      perQuery[index]!.recall[strategy] = score.recall;
    }
    perStrategy.set(strategy, scores);
  }
  const strategies = options.strategies.map((strategy) => {
    const scores = perStrategy.get(strategy)!;
    return {
      strategy,
      recall: bootstrapMean(scores.recall),
      mrr: bootstrapMean(scores.mrr),
      ndcg: bootstrapMean(scores.ndcg),
      degraded: scores.degraded,
    };
  });
  const [baseline, ...others] = strategies;
  const comparisons = baseline === undefined ? [] : others.map((other) => {
    const base = perStrategy.get(baseline.strategy)!.recall;
    const gains = perStrategy.get(other.strategy)!.recall.map((value, index) => value - base[index]!);
    return {
      strategy: other.strategy,
      baseline: baseline.strategy,
      recallGain: bootstrapMean(gains),
      separated: other.recall.interval[0] > baseline.recall.interval[1],
    };
  });
  return { k: options.k, queries: queries.length, strategies, comparisons, perQuery };
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const withInterval = (value: MeanWithInterval) => `${percent(value.mean)} (${percent(value.interval[0])}–${percent(value.interval[1])})`;

/** Renders an evaluation as a Markdown report. */
export function renderRetrievalEvaluation(evaluation: RetrievalEvaluation, title: string): string {
  return [
    `# ${title}`,
    '',
    `${evaluation.queries} questions; the top ${evaluation.k} chunks of each retrieval are scored by the concepts they come from. Intervals are 95% bootstrap intervals over questions.`,
    '',
    `| Strategy | Recall@${evaluation.k} | MRR | nDCG@${evaluation.k} | Degraded |`,
    '| --- | --- | --- | --- | --- |',
    ...evaluation.strategies.map((score) => `| ${score.strategy} | ${withInterval(score.recall)} | ${withInterval(score.mrr)} | ${withInterval(score.ndcg)} | ${score.degraded} |`),
    '',
    '| Against the baseline | Recall gain (paired) | Intervals apart |',
    '| --- | --- | --- |',
    ...evaluation.comparisons.map((comparison) => `| ${comparison.strategy} vs ${comparison.baseline} | ${withInterval(comparison.recallGain)} | ${comparison.separated ? 'yes' : 'no'} |`),
    '',
  ].join('\n');
}
