/**
 * Pareto-frontier analysis across experiment variants, each a
 * (pass rate, resistance, cost) point; the frontier is the set no
 * other variant beats on every axis. Each frontier
 * point carries a "retune next" hint describing which axes need
 * movement to leave the frontier.
 *
 * Pure function — no DB, no async. The routes / evolver read
 * this and surface the result in /app/admin/cost etc.
 */

export interface ExperimentPoint {
  label: string;
  passRate: number;
  resistance: number;
  costMicros: number;
}

/**
 * A variant placed on the pass-rate, resistance and cost trade-off, flagged when it lies on the
 * frontier or is dominated.
 */
export interface ParetoPoint {
  label: string;
  passRate: number;
  resistance: number;
  costMicros: number;
  isFrontier: boolean;
  dominatedBy: string[];
  retuneHint: string;
}

/**
 * `a` dominates `b` when it is at least as good on every axis and better on
 * one: a higher pass rate, a higher resistance, or a lower cost. Cost is an
 * axis, so a cheaper variant is never discarded for one that is only more
 * accurate.
 */
function dominates(a: ExperimentPoint, b: ExperimentPoint): boolean {
  return (
    a.passRate >= b.passRate &&
    a.resistance >= b.resistance &&
    a.costMicros <= b.costMicros &&
    (a.passRate > b.passRate || a.resistance > b.resistance || a.costMicros < b.costMicros)
  );
}

/**
 * Marks each point as on the Pareto frontier or dominated, naming a dominating point. Pure and
 * deterministic.
 */
export function paretoFrontier(points: ExperimentPoint[]): ParetoPoint[] {
  const frontier: ParetoPoint[] = [];
  for (const p of points) {
    const dominatedBy: string[] = [];
    for (const q of points) {
      if (q === p) continue;
      if (dominates(q, p)) dominatedBy.push(q.label);
    }
    const isFrontier = dominatedBy.length === 0;
    const retuneHint = !isFrontier
      ? suggestRetune(p, points.filter((q) => dominates(q, p)))
      : 'frontier: no change suggested';
    frontier.push({
      label: p.label,
      passRate: p.passRate,
      resistance: p.resistance,
      costMicros: p.costMicros,
      isFrontier,
      dominatedBy,
      retuneHint,
    });
  }
  return frontier;
}

function suggestRetune(p: ExperimentPoint, dominators: ExperimentPoint[]): string {
  if (dominators.length === 0) return 'no change suggested';
  const best = dominators.sort((a, b) => {
    const sa = a.passRate + a.resistance;
    const sb = b.passRate + b.resistance;
    return sb - sa;
  })[0];
  if (!best) return 'no change suggested';
  const dPR = (best.passRate - p.passRate).toFixed(3);
  const dRE = (best.resistance - p.resistance).toFixed(3);
  return `dominated by "${best.label}": pass_rate +${dPR}, resistance +${dRE}`;
}

/**
 * Pick the cheapest frontier point at or above a pass-rate
 * threshold. Used by the CI gate to choose a release.
 */
export function pickCheapestFrontier(
  frontier: ParetoPoint[],
  passRateThreshold: number,
): ParetoPoint | null {
  const eligible = frontier
    .filter((p) => p.isFrontier && p.passRate >= passRateThreshold)
    .sort((a, b) => a.costMicros - b.costMicros);
  return eligible[0] ?? null;
}
