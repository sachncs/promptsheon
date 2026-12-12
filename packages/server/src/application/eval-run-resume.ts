import type { DatasetCase, EvalResult, EvalRun } from '@promptsheon/shared';
import { tallyEvalRun, type EvalRunTally } from '../agents/evaluation/evaluation.js';

/** What an interrupted eval run already scored, and the cases it has left. */
export interface EvalRunRemainder {
  /** The cases of the run's plan it had not scored, in order. */
  cases: DatasetCase[];
  /** How many of the cases it scored passed. */
  passed: number;
  /** Every case the run plans: the ones it scored and the ones left. */
  total: number;
}

/** The remainder of an interrupted eval run, or why it cannot be continued. */
export type EvalRunContinuation =
  | { kind: 'continuable'; remainder: EvalRunRemainder }
  | { kind: 'unavailable'; reason: string };

/**
 * What an interrupted eval run has left to score: the cases of its plan
 * (`plannedCaseIds`, in the order it scores them) after the ones it scored
 * (`scored`), looked up among the dataset's `cases` as they are now. Cases
 * are scored in plan order and never edited, only added or deleted, so the
 * scored ones are the plan's first; a scored case deleted since still counts
 * (its result is kept). A run that recorded no plan, whose results do not
 * follow it, or one of whose cases left was deleted cannot be continued.
 */
export function remainderOf(
  plannedCaseIds: readonly string[] | null,
  scored: ReadonlyArray<Pick<EvalResult, 'caseId' | 'passed'>>,
  cases: readonly DatasetCase[],
): EvalRunContinuation {
  if (!plannedCaseIds) return { kind: 'unavailable', reason: 'the run started before the cases it planned were recorded; start a new run' };
  const done = new Set(plannedCaseIds.slice(0, scored.length));
  const scoredIds = scored.flatMap((result) => (result.caseId === null ? [] : [result.caseId]));
  if (scored.length > plannedCaseIds.length || new Set(scoredIds).size !== scoredIds.length || scoredIds.some((id) => !done.has(id))) {
    return { kind: 'unavailable', reason: 'the cases the run scored do not follow the cases it planned' };
  }
  const byId = new Map(cases.map((testCase) => [testCase.id, testCase]));
  const remaining: DatasetCase[] = [];
  for (const caseId of plannedCaseIds.slice(scored.length)) {
    const testCase = byId.get(caseId);
    if (!testCase) return { kind: 'unavailable', reason: `case ${caseId} the run had not scored was deleted from the dataset` };
    remaining.push(testCase);
  }
  return {
    kind: 'continuable',
    remainder: { cases: remaining, passed: scored.filter((result) => result.passed).length, total: plannedCaseIds.length },
  };
}

/**
 * The tally of a continued run over every case it plans: the cases its
 * interrupted run scored (`remainder`) and the ones the continuation scored
 * (`continued`, over the remainder's cases only).
 */
export function continuedTally(remainder: Pick<EvalRunRemainder, 'passed' | 'total'>, continued: Pick<EvalRun, 'passed'>): EvalRunTally {
  return tallyEvalRun(remainder.passed + continued.passed, remainder.total);
}
