import type { EvalRun } from '@promptsheon/shared';
import type { ReleaseEvaluationGate } from './release-service.js';

/** Score a release's newest completed evaluation must reach to count as healthy. */
export const MINIMUM_RELEASE_EVALUATION_SCORE = 0.7;

/**
 * Outcome of judging a release's evaluation history.
 *
 * - `pass`: the newest completed run passed and met the score floor.
 * - `fail`: the newest completed run failed, errored or scored below the floor.
 * - `pending`: no run has completed yet, but at least one is still running.
 * - `none`: the release has never been evaluated.
 */
export type EvaluationVerdict = 'pass' | 'fail' | 'pending' | 'none';

/** A verdict together with the run that decided it, when one did. */
export interface EvaluationAssessment {
  verdict: EvaluationVerdict;
  run?: EvalRun;
}

/**
 * Judge a release by its newest completed evaluation run.
 *
 * This is the single rule shared by the promotion gate and the canary
 * monitor so the two can never disagree. A stale pass cannot outvote a
 * later failure, and a run that is still `running` is neither a pass nor
 * a failure: it is skipped in favour of the newest finished run.
 */
export function assessEvaluationHistory(
  runs: readonly EvalRun[],
  minimumScore: number = MINIMUM_RELEASE_EVALUATION_SCORE,
): EvaluationAssessment {
  const newestFirst = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const completed = newestFirst.find((run) => run.status !== 'running');
  if (!completed) return { verdict: newestFirst.length > 0 ? 'pending' : 'none' };
  const healthy = completed.status === 'passed' && completed.score >= minimumScore;
  return { verdict: healthy ? 'pass' : 'fail', run: completed };
}

/** Read port needed to build the promotion gate. */
export interface ReleaseEvaluationSource {
  findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[];
}

/** Build the promotion gate from {@link assessEvaluationHistory}. */
export function createReleaseEvaluationGate(
  source: ReleaseEvaluationSource,
  minimumScore: number = MINIMUM_RELEASE_EVALUATION_SCORE,
): ReleaseEvaluationGate {
  return {
    hasPassingEvaluation: (releaseId, organizationId) =>
      assessEvaluationHistory(source.findRunsByReleaseIdInOrg(releaseId, organizationId), minimumScore).verdict === 'pass',
  };
}
