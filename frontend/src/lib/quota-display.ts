import type { UserQuota } from './api';

const DOLLARS_PER_MICRO = 1 / 1_000_000;

/** Micro-dollars as dollars, e.g. `$0.25`. */
export function dollars(micros: number): string {
  return `$${(micros * DOLLARS_PER_MICRO).toFixed(2)}`;
}

/**
 * The most one run without its own ceiling holds of each limited dimension, e.g.
 * `25% per run: 250 tokens, $0.25`; `25% per run` alone when no token or cost limit is set.
 * Mirrors the server's rounding: the percent of the limit, rounded down, never below one unit.
 */
export function perRunCapLine(quota: Pick<UserQuota, 'runCapPercent' | 'dailyTokens' | 'dailyCostMicros'>): string {
  const cap = (limit: number) => Math.max(1, Math.floor((limit * quota.runCapPercent) / 100));
  const parts = [
    ...(quota.dailyTokens === null ? [] : [`${cap(quota.dailyTokens).toLocaleString('en-US')} tokens`]),
    ...(quota.dailyCostMicros === null ? [] : [dollars(cap(quota.dailyCostMicros))]),
  ];
  return parts.length === 0 ? `${quota.runCapPercent}% per run` : `${quota.runCapPercent}% per run: ${parts.join(', ')}`;
}

/** What the person's in-flight runs hold now, e.g. `2 runs in flight hold 500 tokens, $0.50`, or that none do. */
export function reservedLine(quota: Pick<UserQuota, 'reserved' | 'dailyTokens' | 'dailyCostMicros'>): string {
  const { jobs, tokens, costMicros } = quota.reserved;
  if (jobs === 0) return 'nothing held by runs in flight';
  const parts = [
    ...(quota.dailyTokens === null ? [] : [`${tokens.toLocaleString('en-US')} tokens`]),
    ...(quota.dailyCostMicros === null ? [] : [dollars(costMicros)]),
  ];
  const runs = `${jobs} run${jobs === 1 ? '' : 's'} in flight`;
  return parts.length === 0 ? runs : `${runs} hold ${parts.join(', ')}`;
}

/**
 * Reads the per-run cap field: blank is the default; otherwise a whole percent from 1 to 100.
 * Returns the percent, undefined for the default, or null when it is not valid.
 */
export function readRunCapPercent(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) return null;
  const percent = Number(trimmed);
  return percent >= 1 && percent <= 100 ? percent : null;
}
