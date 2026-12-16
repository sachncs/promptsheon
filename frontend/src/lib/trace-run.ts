/**
 * How a trace reads to a person: a run is named by the capability version it ran rather than its
 * manifest hash, and each span's cost is shown precisely enough, and as a share of the run, to
 * tell spans apart and find the most expensive one.
 */

import type { TraceRunSummary, TraceSpan } from './api.ts';

/** Prefix the server gives the name of a run that replayed an earlier execution. */
const REPLAY_NAME_PREFIX = 'replay:';

/** Decimals always shown for a span's cost, as `formatUsd` shows run totals. */
const MIN_COST_DECIMALS = 4;

/** Significant digits kept beyond the leading zeros of a small cost. */
const COST_SIGNIFICANT_DIGITS = 3;

/** Most decimals ever shown, so a vanishing cost never prints as a long run of zeros. */
const MAX_COST_DECIMALS = 10;

/**
 * The run's title: `City namer v2` when the server tied it to a capability version (with
 * `· replay` for a replay), else the server's own name for the run.
 */
export function traceRunTitle(run: Pick<TraceRunSummary, 'name' | 'capability'>): string {
  if (!run.capability) return run.name;
  const title = `${run.capability.name} v${run.capability.version}`;
  return run.name.startsWith(REPLAY_NAME_PREFIX) ? `${title} · replay` : title;
}

/**
 * A span cost in USD with enough decimals to keep three significant digits: `$0.000215`, not
 * `$0.0002`, so spans whose costs differ read differently.
 */
export function formatSpanCost(costUsd: number): string {
  if (costUsd <= 0) return `$${(0).toFixed(MIN_COST_DECIMALS)}`;
  const leadingZeros = Math.max(0, Math.ceil(-Math.log10(costUsd)));
  const decimals = Math.min(MAX_COST_DECIMALS, Math.max(MIN_COST_DECIMALS, leadingZeros + COST_SIGNIFICANT_DIGITS - 1));
  return `$${costUsd.toFixed(decimals)}`;
}

/** What the span tree needs to show each span's share of the run's cost. */
export interface SpanCosts {
  /** Sum of every costed span. */
  readonly total: number;
  /** The single span that cost the most, or null when no span, or more than one, has the highest cost. */
  readonly mostExpensiveId: string | null;
}

/** The spans' total cost and the one that cost the most, when a single span did. */
export function spanCosts(spans: readonly Pick<TraceSpan, 'id' | 'costUsd'>[]): SpanCosts {
  let total = 0;
  let highest = 0;
  let highestIds: string[] = [];
  for (const span of spans) {
    const cost = span.costUsd ?? 0;
    if (cost <= 0) continue;
    total += cost;
    if (cost > highest) {
      highest = cost;
      highestIds = [span.id];
    } else if (cost === highest) {
      highestIds.push(span.id);
    }
  }
  // One costed span is trivially the most expensive; marking it would say nothing.
  const costed = spans.filter((span) => (span.costUsd ?? 0) > 0).length;
  const mostExpensiveId = costed > 1 && highestIds.length === 1 ? highestIds[0] ?? null : null;
  return { total, mostExpensiveId };
}

/** A span's share of the run's cost in whole percent: `27%`, or `<1%` for a share that rounds to none. */
export function spanCostShare(costUsd: number, total: number): string {
  if (total <= 0 || costUsd <= 0) return '0%';
  const percent = Math.round((costUsd / total) * 100);
  return percent === 0 ? '<1%' : `${percent}%`;
}
