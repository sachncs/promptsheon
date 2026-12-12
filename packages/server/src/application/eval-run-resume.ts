import type { DatasetCase, EvalResult, EvalRun } from '@promptsheon/shared';
import { tallyEvalRun, type EvalRunTally } from '../agents/evaluation/evaluation.js';

/** Why a run that recorded no plan cannot be continued. */
const NO_PLAN = 'the run started before the cases it planned were recorded; start a new run';

/**
 * Why an interrupted run whose results the retention sweep deleted cannot be
 * continued: which cases it scored is no longer known, and continuing it as
 * if it had scored none would execute, and charge, them again.
 */
export const RESULTS_PURGED_REASON = 'the retention sweep deleted the results the run recorded, so what it already scored is no longer known; start a new run';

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
  if (!plannedCaseIds) return { kind: 'unavailable', reason: NO_PLAN };
  const unfollowed = planNotFollowed(plannedCaseIds, scored);
  if (unfollowed !== null) return { kind: 'unavailable', reason: unfollowed };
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

/** A continuation that covers the dataset as it is now: what it has left, and the plan it records. */
export interface CurrentEvalRunRemainder extends EvalRunRemainder {
  /**
   * The cases the continuation plans, in order: the ones its interrupted run
   * scored, then the ones left. Recorded with it, so a continuation cut short
   * in turn continues from every case either run scored.
   */
  plannedCaseIds: string[];
}

/** The current remainder of an interrupted eval run, or why it cannot be continued. */
export type CurrentEvalRunContinuation =
  | { kind: 'continuable'; remainder: CurrentEvalRunRemainder }
  | { kind: 'unavailable'; reason: string };

/**
 * What an interrupted eval run has left to cover the dataset as it is now:
 * every case of `cases` it had not scored, in dataset order, so cases added
 * since it started are scored too and a case deleted since it was planned is
 * no longer owed. The cases it scored stay counted (a scored case deleted
 * since included, as its result is kept), so the continuation's total is the
 * results it will hold. A run that recorded no plan, or whose results do not
 * follow it, cannot be continued.
 */
export function currentRemainderOf(
  plannedCaseIds: readonly string[] | null,
  scored: ReadonlyArray<Pick<EvalResult, 'caseId' | 'passed'>>,
  cases: readonly DatasetCase[],
): CurrentEvalRunContinuation {
  if (!plannedCaseIds) return { kind: 'unavailable', reason: NO_PLAN };
  const unfollowed = planNotFollowed(plannedCaseIds, scored);
  if (unfollowed !== null) return { kind: 'unavailable', reason: unfollowed };
  const done = new Set(plannedCaseIds.slice(0, scored.length));
  const remaining = cases.filter((testCase) => !done.has(testCase.id));
  return {
    kind: 'continuable',
    remainder: {
      cases: remaining,
      passed: scored.filter((result) => result.passed).length,
      total: scored.length + remaining.length,
      plannedCaseIds: [...plannedCaseIds.slice(0, scored.length), ...remaining.map((testCase) => testCase.id)],
    },
  };
}

/**
 * Why the results a run `scored` are not the first cases of its plan, in
 * order and each once; null when they are. Cases are scored in plan order,
 * so anything else is not the run's own plan.
 */
function planNotFollowed(plannedCaseIds: readonly string[], scored: ReadonlyArray<Pick<EvalResult, 'caseId'>>): string | null {
  const done = new Set(plannedCaseIds.slice(0, scored.length));
  const scoredIds = scored.flatMap((result) => (result.caseId === null ? [] : [result.caseId]));
  if (scored.length > plannedCaseIds.length || new Set(scoredIds).size !== scoredIds.length || scoredIds.some((id) => !done.has(id))) {
    return 'the cases the run scored do not follow the cases it planned';
  }
  return null;
}

/**
 * The tally of a continued run over every case it plans: the cases its
 * interrupted run scored (`remainder`) and the ones the continuation scored
 * (`continued`, over the remainder's cases only).
 */
export function continuedTally(remainder: Pick<EvalRunRemainder, 'passed' | 'total'>, continued: Pick<EvalRun, 'passed'>): EvalRunTally {
  return tallyEvalRun(remainder.passed + continued.passed, remainder.total);
}
