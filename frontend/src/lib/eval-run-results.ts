import type { EvalResult, EvalRun } from './api';

/**
 * What the eval run page can say about a run's case results: still being
 * read, deleted by the retention sweep (which keeps the run and its counts),
 * or read.
 */
export type EvalRunResultsView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'purged'; readonly purgedAt: string }
  | { readonly kind: 'loaded'; readonly rows: EvalResult[] };

/**
 * The view of `run`'s results, given what the results query holds so far
 * (`undefined` until it first answers). A run whose results retention deleted
 * is shown as purged even before, or without, the read: its results list is
 * empty because they are gone, not because none were scored.
 */
export function evalRunResultsView(
  run: Pick<EvalRun, 'resultsPurgedAt'>,
  results: EvalResult[] | undefined,
): EvalRunResultsView {
  if (run.resultsPurgedAt !== undefined) return { kind: 'purged', purgedAt: run.resultsPurgedAt };
  if (results === undefined) return { kind: 'loading' };
  return { kind: 'loaded', rows: results };
}

/**
 * How many of a run's cases were scored, as a sentence fragment, or null while
 * that is not known (results still loading or deleted), so a page never shows
 * "0 of N" for a count it has not read.
 */
export function scoredCasesText(view: EvalRunResultsView, total: number): string | null {
  return view.kind === 'loaded' ? `${view.rows.length} of ${total} cases scored` : null;
}
