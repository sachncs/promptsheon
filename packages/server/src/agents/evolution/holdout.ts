import { createHash } from 'node:crypto';

/** Fraction of dataset cases kept out of the reviser's sight by default. */
export const DEFAULT_HOLDOUT_FRACTION = 0.3;

/** Cases split into those the reviser may learn from and those it never sees. */
export interface CaseSplit<T> {
  train: T[];
  holdout: T[];
}

function orderKey(id: string): string {
  return createHash('sha256').update(id).digest('hex');
}

/**
 * Deterministically split cases into a training and a held-out set.
 *
 * Membership depends only on each case id, so the same dataset always splits
 * the same way and adding a case never reshuffles existing assignments.
 * Fewer than two cases cannot be split: everything is training data and the
 * held-out set is empty, which callers must treat as "no held-out evidence".
 */
export function splitCases<T extends { id: string }>(cases: readonly T[], holdoutFraction: number): CaseSplit<T> {
  if (cases.length < 2 || holdoutFraction <= 0) return { train: [...cases], holdout: [] };
  const ordered = [...cases].sort((a, b) => orderKey(a.id).localeCompare(orderKey(b.id)));
  const holdoutSize = Math.min(cases.length - 1, Math.max(1, Math.round(cases.length * holdoutFraction)));
  return { holdout: ordered.slice(0, holdoutSize), train: ordered.slice(holdoutSize) };
}
