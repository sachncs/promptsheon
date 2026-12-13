import vm from 'node:vm';

/**
 * Longest a single caller-supplied regex match may run, in milliseconds. A
 * linear pattern over the largest accepted input finishes in about a
 * millisecond, so this limit only stops a pattern that is backtracking.
 */
export const REGEX_MATCH_TIMEOUT_MS = 100;

/** Outcome of one bounded match. */
export type BoundedRegexOutcome =
  | { kind: 'match' }
  | { kind: 'no_match' }
  /** The match ran past its time limit and was interrupted; whether it matches is unknown. */
  | { kind: 'timeout'; limitMs: number }
  /** The matcher's total budget was spent before this match, so it was not attempted. */
  | { kind: 'budget_exhausted'; budgetMs: number }
  /** The engine itself failed (for example a stack overflow); whether it matches is unknown. */
  | { kind: 'error'; message: string };

/** Limits a {@link BoundedRegexMatcher} enforces. */
export interface BoundedRegexLimits {
  /** Longest one match may run, in milliseconds. */
  perMatchMs: number;
  /** Total matching time the matcher may spend across all its matches, in milliseconds. */
  totalMs: number;
}

const TIMEOUT_ERROR_CODE = 'ERR_SCRIPT_EXECUTION_TIMEOUT';

// The only code ever run in the context; it reads the two values the matcher sets on the context's global.
const TEST_SCRIPT = new vm.Script('regex.test(input)');

/**
 * Runs caller-supplied regular expressions under a hard time limit.
 *
 * JavaScript regexes backtrack, and no structural screen catches every
 * pattern that does so catastrophically: `/.*.*.*z/` runs for tens of seconds
 * on a few thousand characters, synchronously, on the event loop every tenant
 * shares. Each match therefore runs through `vm.Script#runInContext` with a
 * `timeout`: V8 terminates the running regex when the watchdog fires. This
 * keeps the callers synchronous (the guardrail API is), at the cost of
 * blocking the loop for at most the limit, instead of moving to a worker.
 *
 * Each matcher also has a total budget, so a caller that runs many matches
 * (many trials, graders, values or nodes) blocks the event loop for at most
 * `totalMs` in all, however many of them time out. One matcher belongs to one
 * unit of work, such as one eval run or one guardrail check.
 */
export class BoundedRegexMatcher {
  private spentMs = 0;
  private context: vm.Context | null = null;

  /** Throws when a limit is not a positive finite number: a zero or infinite limit would disable the bound. */
  constructor(private readonly limits: BoundedRegexLimits) {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isFinite(value) || value <= 0) throw new RangeError(`BoundedRegexMatcher ${name} must be a positive finite number, got ${value}`);
    }
  }

  /**
   * Tests `regex` against `input` within the per-match limit and what is left
   * of the total budget. Never throws: a timeout, an exhausted budget and an
   * engine failure are returned as outcomes for the caller to decide on.
   */
  test(regex: RegExp, input: string): BoundedRegexOutcome {
    const remainingMs = this.limits.totalMs - this.spentMs;
    if (remainingMs <= 0) return { kind: 'budget_exhausted', budgetMs: this.limits.totalMs };
    // vm timeouts are whole milliseconds; a sub-millisecond remainder still gets one.
    const limitMs = Math.max(1, Math.ceil(Math.min(this.limits.perMatchMs, remainingMs)));
    // A global or sticky regex resumes from lastIndex; every test must start from the beginning.
    regex.lastIndex = 0;
    const context = this.ensureContext();
    context['regex'] = regex;
    context['input'] = input;
    const started = performance.now();
    try {
      return TEST_SCRIPT.runInContext(context, { timeout: limitMs }) === true ? { kind: 'match' } : { kind: 'no_match' };
    } catch (error) {
      if (isTimeout(error)) return { kind: 'timeout', limitMs };
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
    } finally {
      this.spentMs += performance.now() - started;
      // The context must not keep a large input alive between matches.
      context['regex'] = undefined;
      context['input'] = undefined;
    }
  }

  /** Created on first use: most matchers belong to work that never reaches a regex. */
  private ensureContext(): vm.Context {
    this.context ??= vm.createContext();
    return this.context;
  }
}

// Checked structurally: the error can come from another realm (a test runner's or the vm's), where instanceof Error fails.
function isTimeout(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === TIMEOUT_ERROR_CODE;
}

/** Reason an outcome left the match undecided, or null when the match was decided. */
export function undecidedMatchReason(outcome: BoundedRegexOutcome): string | null {
  switch (outcome.kind) {
    case 'match':
    case 'no_match':
      return null;
    case 'timeout':
      return `regex match timed out after ${outcome.limitMs} ms`;
    case 'budget_exhausted':
      return `regex time budget of ${outcome.budgetMs} ms exhausted`;
    case 'error':
      return `regex match failed (${outcome.message})`;
  }
}
