/**
 * Trajectory metrics: how the tools an agent called compare with the path
 * it was expected to take. Pure and deterministic; tool calls are compared
 * by name, each expected call matching at most one actual call.
 */

/** How strictly the order of the expected calls is held. */
export type TrajectoryOrder = 'exact' | 'in_order' | 'any_order';

/** The path an agent is expected to take. */
export interface TrajectoryExpectation {
  /** Tools the agent should call, in the order it should call them. */
  expected: readonly string[];
  /**
   * `exact`: the calls are the expected ones in that order, nothing more.
   * `in_order`: the expected calls appear in order, other calls may interleave.
   * `any_order`: every expected call appears, in any order.
   */
  order: TrajectoryOrder;
  /** Tools the agent must never call. */
  forbidden?: readonly string[];
  /** Most calls the agent may make. */
  maxSteps?: number;
}

/** How a trajectory measured against its expectation. */
export interface TrajectoryScore {
  /** Share of actual calls that were expected; 1 when no calls were made. */
  precision: number;
  /** Share of expected calls that were made; 1 when none were expected. */
  recall: number;
  /** Harmonic mean of precision and recall; 0 when a forbidden tool was called. */
  score: number;
  /** Whether the calls satisfy the requested order. */
  orderHeld: boolean;
  /** Forbidden tools that were called, in call order. */
  forbiddenCalls: string[];
  steps: number;
  withinBudget: boolean;
  /** The order held, no forbidden tool was called and the step budget was kept. */
  passed: boolean;
}

/** Scores the tool names an agent called, in call order, against `expectation`. */
export function scoreTrajectory(actual: readonly string[], expectation: TrajectoryExpectation): TrajectoryScore {
  const matched = multisetOverlap(actual, expectation.expected);
  const precision = actual.length === 0 ? 1 : matched / actual.length;
  const recall = expectation.expected.length === 0 ? 1 : matched / expectation.expected.length;
  const forbidden = new Set(expectation.forbidden ?? []);
  const forbiddenCalls = actual.filter((tool) => forbidden.has(tool));
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const orderHeld = holdsOrder(actual, expectation.expected, expectation.order);
  const withinBudget = expectation.maxSteps === undefined || actual.length <= expectation.maxSteps;
  return {
    precision,
    recall,
    score: forbiddenCalls.length > 0 ? 0 : f1,
    orderHeld,
    forbiddenCalls,
    steps: actual.length,
    withinBudget,
    passed: orderHeld && forbiddenCalls.length === 0 && withinBudget,
  };
}

function holdsOrder(actual: readonly string[], expected: readonly string[], order: TrajectoryOrder): boolean {
  switch (order) {
    case 'exact':
      return actual.length === expected.length && actual.every((tool, index) => tool === expected[index]);
    case 'in_order':
      return isSubsequence(expected, actual);
    case 'any_order':
      return multisetOverlap(actual, expected) === expected.length;
  }
}

/** Whether `needle` appears in `haystack` in order, possibly with gaps. */
function isSubsequence(needle: readonly string[], haystack: readonly string[]): boolean {
  let next = 0;
  for (const tool of haystack) {
    if (next < needle.length && tool === needle[next]) next++;
  }
  return next === needle.length;
}

/** Calls the two lists share, counting each repeat once per occurrence on both sides. */
function multisetOverlap(a: readonly string[], b: readonly string[]): number {
  const remaining = new Map<string, number>();
  for (const tool of b) remaining.set(tool, (remaining.get(tool) ?? 0) + 1);
  let overlap = 0;
  for (const tool of a) {
    const left = remaining.get(tool) ?? 0;
    if (left > 0) {
      overlap++;
      remaining.set(tool, left - 1);
    }
  }
  return overlap;
}
