import type { EvalRun } from '@promptsheon/shared';

/** Earlier runs the baseline is the median of: recent enough to follow deliberate change, enough to ride out one noisy run. */
const BASELINE_RUNS = 5;
/** Fewer earlier runs than this is no baseline at all. */
const MIN_BASELINE_RUNS = 3;
/** A score this far below the baseline is drift, not noise. */
export const DRIFT_DROP = 0.1;

/** A run that scored markedly below its release's recent history on the same dataset. */
export interface ScoreDrift {
  runId: string;
  datasetId: string;
  score: number;
  /** Median score of the earlier runs compared against. */
  baseline: number;
  baselineRuns: number;
}

const isFinished = (run: EvalRun): boolean => run.status === 'passed' || run.status === 'failed';

/**
 * Compares a finished run with the median of the same release's last
 * {@link BASELINE_RUNS} finished runs on the same dataset. The release's
 * manifest is fixed, so a drop there points at the model or a tool behaving
 * differently, which a passing threshold alone would not reveal until it
 * crossed the line.
 *
 * @param history - runs of the same release, in any order; the run itself and later runs are ignored.
 */
export function detectScoreDrift(run: EvalRun, history: readonly EvalRun[]): ScoreDrift | null {
  if (!isFinished(run)) return null;
  const earlier = history
    .filter((other) => other.id !== run.id && other.datasetId === run.datasetId && isFinished(other) && other.startedAt < run.startedAt)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, BASELINE_RUNS)
    .map((other) => other.score)
    .sort((a, b) => a - b);
  if (earlier.length < MIN_BASELINE_RUNS) return null;
  const middle = Math.floor(earlier.length / 2);
  const baseline = earlier.length % 2 === 1 ? earlier[middle]! : (earlier[middle - 1]! + earlier[middle]!) / 2;
  if (baseline - run.score <= DRIFT_DROP) return null;
  return { runId: run.id, datasetId: run.datasetId, score: run.score, baseline, baselineRuns: earlier.length };
}
