import { describe, expect, it } from 'vitest';
import { attachSpendGuard, type SpendGuardOptions } from '../src/agents/executor/spend-guard.js';
import { suitePasses } from '../src/application/eval-suite-service.js';

const graded = (weightedScore: number, extra: { vetoedBy?: string[]; evaluated?: boolean } = {}) => ({
  weightedScore,
  ...(extra.vetoedBy ? { vetoedBy: extra.vetoedBy } : {}),
  results: [{ evaluated: extra.evaluated ?? true }],
});

describe('suitePasses', () => {
  it('fails a suite with no graded trials', () => {
    expect(suitePasses([], 0)).toBe(false);
  });

  it('passes a mean exactly at the threshold and fails one just below it', () => {
    expect(suitePasses([graded(0.6), graded(0.8)], 0.7)).toBe(true);
    expect(suitePasses([graded(0.6), graded(0.79)], 0.7)).toBe(false);
  });

  it('averages rather than sums the trial scores', () => {
    expect(suitePasses([graded(0.5), graded(0.5)], 0.9)).toBe(false);
  });

  it('fails when one trial was vetoed or not evaluated, whatever the mean', () => {
    expect(suitePasses([graded(1), graded(1, { vetoedBy: ['must-cite'] })], 0.5)).toBe(false);
    expect(suitePasses([graded(1), graded(1, { evaluated: false })], 0.5)).toBe(false);
    expect(suitePasses([graded(1), graded(1, { vetoedBy: [] })], 0.5)).toBe(true);
  });
});

/** Drives the guard's BeforeModelCall hook directly; returns each call's `cancel` value. */
function guardedCalls(options: Partial<SpendGuardOptions> & Pick<SpendGuardOptions, 'spentUsd'>, calls: number) {
  let hook: ((event: { cancel: boolean | string }) => void) | undefined;
  const blocked: string[] = [];
  const reserved: number[] = [];
  const guard = attachSpendGuard({ addHook: ((_event: unknown, callback: (event: { cancel: boolean | string }) => void) => { hook = callback; return () => undefined; }) as never }, {
    estimateUsd: 1,
    perInvocationUsd: 10,
    heldUsd: () => 2,
    reserve: (additional) => { reserved.push(additional); return undefined; },
    onBlocked: (reason) => blocked.push(reason),
    ...options,
  });
  const cancels = Array.from({ length: calls }, () => {
    const event = { cancel: false as boolean | string };
    hook?.(event);
    return event.cancel;
  });
  return { cancels, blocked, reserved, guard };
}

describe('attachSpendGuard', () => {
  it('never refuses the first model call, which the pre-invocation check already covered', () => {
    expect(guardedCalls({ spentUsd: () => 100 }, 1).cancels).toEqual([false]);
  });

  it('allows a follow-up call that lands exactly on the per-invocation cap and refuses one past it', () => {
    expect(guardedCalls({ spentUsd: () => 9, heldUsd: () => 10 }, 2).cancels).toEqual([false, false]);
    const over = guardedCalls({ spentUsd: () => 9.5, heldUsd: () => 10 }, 2);
    expect(over.cancels[1]).toMatch(/per-invocation \$10 exceeded/);
    expect(over.guard.blockedReason()).toMatch(/per-invocation/);
  });

  it('tops the reservation up by the shortfall, and only when the hold is short', () => {
    expect(guardedCalls({ spentUsd: () => 3, heldUsd: () => 2 }, 2).reserved).toEqual([2]);
    expect(guardedCalls({ spentUsd: () => 1, heldUsd: () => 2 }, 2).reserved).toEqual([]);
  });

  it('refuses when the daily caps cannot be reserved, then cancels every later call once', () => {
    const run = guardedCalls({ spentUsd: () => 3, reserve: () => 'org-daily $100 exceeded' }, 4);
    expect(run.cancels.slice(1)).toEqual(['model call refused: org-daily $100 exceeded', true, true]);
    expect(run.blocked).toEqual(['org-daily $100 exceeded']);
  });
});
