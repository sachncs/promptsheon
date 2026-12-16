import type { EvalRun } from '@promptsheon/shared';
import type { ReleaseEvaluationGate } from './release-service.js';

/** Score a release's newest completed evaluation must reach to count as healthy. */
export const MINIMUM_RELEASE_EVALUATION_SCORE = 0.7;

/**
 * Outcome of judging a release's evaluation history.
 *
 * - `pass`: every dataset's newest finished run passed and met the score floor.
 * - `fail`: some dataset's newest finished run failed, errored or scored below the floor.
 * - `pending`: no dataset failed, but a dataset has only a run still in progress.
 * - `none`: some dataset has never been evaluated.
 */
type EvaluationVerdict = 'pass' | 'fail' | 'pending' | 'none';

/**
 * Whether a run ended with a measurement of its release. A run still running
 * has not; a cancelled or interrupted one never will, so it decides nothing
 * and an earlier finished run keeps deciding.
 */
export function measuredRun(run: EvalRun): boolean {
  return run.status === 'passed' || run.status === 'failed' || run.status === 'error';
}

/**
 * The runs a canary rule's evaluation window admits as evidence at `nowMs`:
 * every run still running, and each other run that finished within the last
 * `windowSeconds` (a run with no recorded finish is dated by its start).
 * Without a window every run is admitted, so the newest finished run decides
 * however old it is.
 */
export function runsWithinWindow(runs: readonly EvalRun[], windowSeconds: number | null | undefined, nowMs: number): readonly EvalRun[] {
  if (windowSeconds === null || windowSeconds === undefined) return runs;
  const cutoff = nowMs - windowSeconds * 1000;
  return runs.filter((run) => run.status === 'running' || Date.parse(run.finishedAt ?? run.startedAt) >= cutoff);
}

/** Why a release with a window was left alone when no evaluation of it finished within the window. */
export function noEvidenceWithinWindow(windowSeconds: number): string {
  return `no evaluation finished within the canary window (the last ${windowSeconds}s)`;
}

/** A verdict together with the run that decided it, when one did. */
export interface EvaluationAssessment {
  verdict: EvaluationVerdict;
  /** The failing run, or for a pass the lowest-scoring of the passing runs. */
  run?: EvalRun;
}

/**
 * Judge a release by the runs the product made of its own manifest.
 *
 * This is the single rule shared by the promotion gate, the canary monitor
 * and alerts, so they can never disagree. Runs scored against outputs a
 * caller supplied are ignored: they never executed the release. Each dataset
 * is judged by its newest finished run, so a stale pass cannot outvote a
 * later failure and one dataset's pass cannot hide another's failure. A run
 * still `running` is neither a pass nor a failure, and a cancelled or
 * interrupted one is ignored (see {@link measuredRun}). When `datasetIds` is
 * given, each of those datasets must have been evaluated for a pass.
 */
export function assessEvaluationHistory(
  runs: readonly EvalRun[],
  minimumScore: number = MINIMUM_RELEASE_EVALUATION_SCORE,
  datasetIds?: readonly string[],
): EvaluationAssessment {
  const executed = runs.filter((run) => run.source === 'release' && (run.status === 'running' || measuredRun(run)));
  const datasets = datasetIds ?? [...new Set(executed.map((run) => run.datasetId))];
  if (datasets.length === 0) return { verdict: 'none' };
  const decided: EvalRun[] = [];
  let pending = false;
  let unevaluated = false;
  for (const datasetId of datasets) {
    const newestFirst = executed.filter((run) => run.datasetId === datasetId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const finished = newestFirst.find(measuredRun);
    if (finished) decided.push(finished);
    else if (newestFirst.length > 0) pending = true;
    else unevaluated = true;
  }
  const failing = decided.find((run) => !(run.status === 'passed' && run.score >= minimumScore));
  if (failing) return { verdict: 'fail', run: failing };
  if (unevaluated) return { verdict: 'none' };
  if (pending) return { verdict: 'pending' };
  const weakest = [...decided].sort((a, b) => a.score - b.score)[0];
  return weakest ? { verdict: 'pass', run: weakest } : { verdict: 'none' };
}

/** Read ports needed to build the promotion gate. */
export interface ReleaseEvaluationSource {
  findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[];
  /** The evaluation datasets of the release's capability; every one must pass. */
  datasetIdsForReleaseInOrg(releaseId: string, organizationId: string): string[];
}

/** Build the promotion gate from {@link assessEvaluationHistory}. */
export function createReleaseEvaluationGate(
  source: ReleaseEvaluationSource,
  minimumScore: number = MINIMUM_RELEASE_EVALUATION_SCORE,
): ReleaseEvaluationGate {
  return {
    hasPassingEvaluation: (releaseId, organizationId) =>
      assessEvaluationHistory(
        source.findRunsByReleaseIdInOrg(releaseId, organizationId),
        minimumScore,
        source.datasetIdsForReleaseInOrg(releaseId, organizationId),
      ).verdict === 'pass',
  };
}
