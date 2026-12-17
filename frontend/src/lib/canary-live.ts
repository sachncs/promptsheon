import { z } from 'zod';

const ArmSchema = z.object({
  scored: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  errored: z.number().int().nonnegative(),
  unscored: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
});

/** `GET /api/releases/:id/canary-live`: a canary's live runs compared with its stable release's in its segment. */
export const CanaryLiveComparisonSchema = z.object({
  canaryReleaseId: z.string(),
  sampleRate: z.number().min(0).max(1),
  windowSeconds: z.number().int().positive().nullable(),
  canary: ArmSchema,
  stable: ArmSchema,
  baselinePassRate: z.number().min(0).max(1).nullable(),
  sequential: z.object({ decision: z.enum(['regressed', 'healthy', 'continue']), observations: z.number().int().nonnegative() }).passthrough().nullable(),
  decision: z.enum(['regressed', 'healthy', 'continue', 'insufficient-baseline']),
  evidence: z.string(),
});

/** One canary's live-traffic comparison, as the rollback monitor reads it. */
export type CanaryLiveComparison = z.infer<typeof CanaryLiveComparisonSchema>;
/** One side of the comparison: the canary's sampled runs, or its stable release's. */
export type CanaryLiveArm = CanaryLiveComparison['canary'];

/** The decision in a few words, and the tone the page shows it in. */
export function liveDecisionLabel(decision: CanaryLiveComparison['decision']): { label: string; tone: 'error' | 'active' | 'pending' | 'neutral' } {
  switch (decision) {
    case 'regressed': return { label: 'Regressed on live traffic', tone: 'error' };
    case 'healthy': return { label: 'No worse than stable', tone: 'active' };
    case 'continue': return { label: 'Collecting live samples', tone: 'pending' };
    case 'insufficient-baseline': return { label: 'Too few samples to compare', tone: 'neutral' };
  }
}

/** An arm's pass rate as text, e.g. `18 of 20 passed (90%)`, or that none was scored. */
export function armPassRate(arm: CanaryLiveArm): string {
  if (arm.scored === 0) return 'none scored yet';
  return `${arm.passed} of ${arm.scored} passed (${Math.round((arm.passed / arm.scored) * 100)}%)`;
}

/** What an arm's samples that could not enter the comparison were, or null when there were none. */
export function armLeftOut(arm: CanaryLiveArm): string | null {
  const parts = [
    ...(arm.unscored > 0 ? [`${arm.unscored} without a reference answer`] : []),
    ...(arm.errored > 0 ? [`${arm.errored} the scorer could not score`] : []),
  ];
  return parts.length === 0 ? null : `${parts.join(', ')}; not compared`;
}

/** The sample rate and window as one line, e.g. `5% of live runs, over the last 3600s`. */
export function liveSamplingLine(comparison: Pick<CanaryLiveComparison, 'sampleRate' | 'windowSeconds'>): string {
  const share = Math.round(comparison.sampleRate * 10_000) / 100;
  const sampled = share === 0 ? 'Live scoring is off' : `${share}% of live runs scored`;
  return `${sampled}, ${comparison.windowSeconds === null ? 'since the canary started' : `over the last ${comparison.windowSeconds}s`}`;
}
