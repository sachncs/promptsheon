import { createHash } from 'node:crypto';
import {
  DEFAULT_REGRESSION_TEST,
  sequentialRegressionTest,
  type CanaryRequestContext,
  type RegressionTestOptions,
  type SequentialResult,
} from '@promptsheon/shared';
import type { LiveSample } from '../repos/execution-job.js';
import type { CanaryLiveScore, LiveArm } from '../repos/canary-live-score.js';
import { inSegment, type CanaryRelease } from './canary-routing.js';

/**
 * Scored stable runs the comparison needs before the stable release's pass
 * rate is a baseline: with fewer, one lucky or unlucky run would move it too far.
 */
export const MIN_STABLE_LIVE_SAMPLES = 10;

/** A release a request could be routed to, with the live sample rate a canary's rule sets. */
export type SampledRelease = CanaryRelease & { liveSampleRate?: number | undefined };

/**
 * Where in [0, 1) a run falls for sampling: the first 32 bits of the SHA-256
 * of its execution id. The same run always draws the same number, so whether
 * it is sampled is decided once, and the same on every server.
 */
export function liveSampleDraw(executionId: string): number {
  return createHash('sha256').update(executionId, 'utf8').digest().readUInt32BE(0) / 2 ** 32;
}

/**
 * Whether the run that `pickedReleaseId` serves for `request` is drawn into a
 * canary's live-traffic sample, and on which arm:
 * - served by a canary of `pool`: on that canary's `canary` arm;
 * - served by a stable release, for a request in the segment of one of its
 *   canaries: on the first such canary's `stable` arm, the baseline it is compared with.
 *
 * The run is drawn when {@link liveSampleDraw} of `executionId` falls below
 * that canary's `liveSampleRate`. Null when it is not drawn, or there is no canary to compare.
 */
export function liveSampleOf(
  pool: readonly SampledRelease[],
  pickedReleaseId: string | null,
  request: CanaryRequestContext,
  executionId: string,
): LiveSample | null {
  const picked = pool.find((release) => release.id === pickedReleaseId);
  if (!picked) return null;
  const sampled = (canary: SampledRelease, arm: LiveArm): LiveSample | null =>
    liveSampleDraw(executionId) < (canary.liveSampleRate ?? 0) ? { canaryReleaseId: canary.id, arm } : null;
  if (picked.canaryOf !== undefined) return sampled(picked, 'canary');
  const canary = pool.find((release) => release.canaryOf === picked.id && inSegment(release, request));
  return canary ? sampled(canary, 'stable') : null;
}

/** What one arm of the comparison holds: its scored runs, and those that could not enter it. */
export interface LiveArmSummary {
  /** Runs scored pass or fail: the ones the comparison reads. */
  scored: number;
  passed: number;
  /** Runs the scorer could not score (a refused or failed judge call). */
  errored: number;
  /** Runs whose scorer needed a reference answer that was not known. */
  unscored: number;
  /** What scoring this arm's samples cost. */
  costUsd: number;
}

/**
 * How a canary's live runs compare with its stable release's runs in the
 * same segment:
 * - `regressed`: the sequential test found the canary's pass rate below the
 *   stable baseline by the regression test's minimum drop; the monitor rolls it back.
 * - `healthy`: the test found it no worse.
 * - `continue`: too few canary runs yet to tell.
 * - `insufficient-baseline`: fewer than {@link MIN_STABLE_LIVE_SAMPLES} scored
 *   stable runs, or no scored canary run, so nothing was tested.
 */
export type LiveDecision = 'regressed' | 'healthy' | 'continue' | 'insufficient-baseline';

/** The live-traffic comparison of a canary with its stable release, and the decision it gives. */
export interface LiveTrafficComparison {
  canary: LiveArmSummary;
  stable: LiveArmSummary;
  /** The stable release's pass rate, smoothed for its finite sample; null without enough stable runs. */
  baselinePassRate: number | null;
  /** Wald's sequential test over the canary's outcomes, oldest first; null when nothing was tested. */
  sequential: SequentialResult | null;
  decision: LiveDecision;
}

/**
 * The decision rule the canary monitor applies to live traffic. The stable
 * release's scored runs give the baseline pass rate (Laplace-smoothed, as
 * the evaluation comparison smooths it) once there are at least
 * {@link MIN_STABLE_LIVE_SAMPLES}; the canary's scored runs, oldest first,
 * then go through the same sequential test the evaluation comparison uses,
 * so a live regression is called with the same error rates. Errored and
 * unscored samples are counted but never enter the test. Pure: the same
 * scores always give the same decision.
 */
export function compareLiveTraffic(
  scores: readonly Pick<CanaryLiveScore, 'arm' | 'outcome' | 'costUsd'>[],
  options: RegressionTestOptions = DEFAULT_REGRESSION_TEST,
): LiveTrafficComparison {
  const canary = summarize(scores.filter((score) => score.arm === 'canary'));
  const stable = summarize(scores.filter((score) => score.arm === 'stable'));
  if (stable.scored < MIN_STABLE_LIVE_SAMPLES || canary.scored === 0) {
    return { canary, stable, baselinePassRate: null, sequential: null, decision: 'insufficient-baseline' };
  }
  const baselinePassRate = (stable.passed + 1) / (stable.scored + 2);
  const outcomes = scores.filter((score) => score.arm === 'canary' && (score.outcome === 'pass' || score.outcome === 'fail'))
    .map((score) => score.outcome === 'pass');
  const sequential = sequentialRegressionTest(outcomes, baselinePassRate, options);
  return { canary, stable, baselinePassRate, sequential, decision: sequential.decision };
}

/** One line of evidence for a decision, as the rollback and its decision record state it. */
export function describeLiveComparison(comparison: LiveTrafficComparison): string {
  const { canary, stable, baselinePassRate, sequential } = comparison;
  const rates = `canary ${canary.passed}/${canary.scored} passed, stable ${stable.passed}/${stable.scored}`;
  if (!sequential || baselinePassRate === null) return `too few scored live runs to compare (${rates}; at least ${MIN_STABLE_LIVE_SAMPLES} stable needed)`;
  return `live traffic: sequential test ${sequential.decision} after ${sequential.observations} canary runs against a ${baselinePassRate.toFixed(3)} stable baseline (${rates})`;
}

function summarize(scores: readonly Pick<CanaryLiveScore, 'outcome' | 'costUsd'>[]): LiveArmSummary {
  const summary: LiveArmSummary = { scored: 0, passed: 0, errored: 0, unscored: 0, costUsd: 0 };
  for (const score of scores) {
    summary.costUsd += score.costUsd;
    if (score.outcome === 'error') summary.errored++;
    else if (score.outcome === 'unscored') summary.unscored++;
    else {
      summary.scored++;
      if (score.outcome === 'pass') summary.passed++;
    }
  }
  return summary;
}
