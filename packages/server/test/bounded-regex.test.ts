import { describe, it, expect } from 'vitest';
import { validateRegexPattern, type GuardrailSpec } from '@promptsheon/shared';
import { BoundedRegexMatcher, REGEX_MATCH_TIMEOUT_MS } from '../src/security/bounded-regex.js';
import { GraderRunner } from '../src/agents/evaluation/grader-runner.js';
import { executionRegexMatcher, runAllGuardrails, type GuardrailBroadcast } from '../src/agents/executor/guardrails.js';
import { buildLeafManifest } from './helpers/manifest.js';

/**
 * Passes the structural screen yet backtracks cubically: unbounded on its own
 * it takes about 3 s on 300 digits and about 45 s on 1,000, so it proves the
 * time limit, not the screen, is what bounds a match.
 */
const SCREENED_SLOW_PATTERN = '\\d+\\d+\\d+z';
// Long enough that an unbounded match blows the bound, short enough that it still finishes.
const SLOW_INPUT = '1'.repeat(300);
// Far below an unbounded match of SLOW_INPUT; far above a bounded one.
const BOUND_MS = 2_000;

const elapsedSince = (started: number): number => performance.now() - started;

describe('BoundedRegexMatcher', () => {
  it('interrupts a catastrophically backtracking match at its time limit', () => {
    const matcher = new BoundedRegexMatcher({ perMatchMs: REGEX_MATCH_TIMEOUT_MS, totalMs: 1_000 });
    const started = performance.now();
    const outcome = matcher.test(/.*.*.*z/, 'a'.repeat(100_000));
    expect(outcome).toEqual({ kind: 'timeout', limitMs: REGEX_MATCH_TIMEOUT_MS });
    expect(elapsedSince(started)).toBeLessThan(BOUND_MS);
  });

  it('decides ordinary matches, and restarts global regexes from the beginning', () => {
    const matcher = new BoundedRegexMatcher({ perMatchMs: REGEX_MATCH_TIMEOUT_MS, totalMs: 1_000 });
    const global = /hi/g;
    expect(matcher.test(global, 'say hi')).toEqual({ kind: 'match' });
    expect(matcher.test(global, 'say hi')).toEqual({ kind: 'match' });
    expect(matcher.test(/bye/, 'say hi')).toEqual({ kind: 'no_match' });
  });

  it('stops matching once its total budget is spent, however many matches remain', () => {
    const matcher = new BoundedRegexMatcher({ perMatchMs: 50, totalMs: 120 });
    const started = performance.now();
    const kinds = Array.from({ length: 20 }, () => matcher.test(new RegExp(SCREENED_SLOW_PATTERN), SLOW_INPUT).kind);
    // Each timeout spends at least perMatchMs, so at most ceil(120 / 50) = 3 run before the budget is gone;
    // a loaded machine overruns each one and may spend it after two. Every later match is refused.
    const timeouts = kinds.indexOf('budget_exhausted');
    expect(timeouts).toBeGreaterThanOrEqual(1);
    expect(timeouts).toBeLessThanOrEqual(3);
    expect(kinds.slice(0, timeouts)).toEqual(Array.from({ length: timeouts }, () => 'timeout'));
    expect(kinds.slice(timeouts)).toEqual(Array.from({ length: 20 - timeouts }, () => 'budget_exhausted'));
    expect(elapsedSince(started)).toBeLessThan(BOUND_MS);
  });

  it('refuses limits that would disable the bound', () => {
    expect(() => new BoundedRegexMatcher({ perMatchMs: 0, totalMs: 1 })).toThrow(RangeError);
    expect(() => new BoundedRegexMatcher({ perMatchMs: 1, totalMs: Infinity })).toThrow(RangeError);
  });
});

describe('caller-supplied regexes are bounded in time', () => {
  it('uses a pattern the structural screen accepts', () => {
    expect(validateRegexPattern(SCREENED_SLOW_PATTERN)).toBeNull();
  });

  it('a regex_match grader that times out fails the trial as unscored, with the reason', async () => {
    const runner = new GraderRunner([
      { name: 'slow', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: SCREENED_SLOW_PATTERN, field: 'output' } },
    ]);
    const started = performance.now();
    const result = await runner.run({ output: SLOW_INPUT });
    expect(elapsedSince(started)).toBeLessThan(BOUND_MS);
    expect(result.passed).toBe(false);
    expect(result.results[0]).toMatchObject({ passed: false, score: 0, evaluated: false });
    expect(result.results[0]?.reason).toMatch(/slow: regex match timed out/);
  });

  it('bounds a whole run of many trials and graders by the run budget', async () => {
    const spec = (name: string) => ({ name, kind: 'regex_match' as const, weight: 1, config: { kind: 'regex_match' as const, pattern: SCREENED_SLOW_PATTERN, field: 'output' as const } });
    const runner = new GraderRunner(['a', 'b', 'c', 'd', 'e'].map(spec));
    const started = performance.now();
    const reasons: string[] = [];
    for (let trial = 0; trial < 10; trial += 1) {
      const result = await runner.run({ output: SLOW_INPUT });
      reasons.push(...result.results.map((r) => r.reason));
    }
    // 50 matches at 100 ms each would take 5 s; the run budget stops them at about 2 s.
    expect(elapsedSince(started)).toBeLessThan(3_000);
    expect(reasons.at(-1)).toMatch(/regex time budget of \d+ ms exhausted/);
  });

  describe('regex guardrail', () => {
    const discardEvents: GuardrailBroadcast = { publish: () => undefined };
    const spec = (onFailure: GuardrailSpec['onFailure']): GuardrailSpec => ({ type: 'regex', config: { pattern: SCREENED_SLOW_PATTERN }, enabled: true, onFailure });
    const context = { manifest: buildLeafManifest(), nodeId: 'n', executionId: 'e', values: [SLOW_INPUT], phase: 'post' as const };

    it('blocks in block mode when the match times out', () => {
      const events: unknown[] = [];
      const started = performance.now();
      const result = runAllGuardrails([spec('block')], context, { publish: (event) => events.push(event) });
      expect(elapsedSince(started)).toBeLessThan(BOUND_MS);
      expect(result.allowed).toBe(false);
      expect(JSON.stringify(events)).toMatch(/guardrail_block.*regex match timed out/);
    });

    it('warns in warn mode when the match times out', () => {
      const events: unknown[] = [];
      const result = runAllGuardrails([spec('warn')], context, { publish: (event) => events.push(event) });
      expect(result.allowed).toBe(true);
      expect(JSON.stringify(events)).toMatch(/guardrail_warn.*regex match timed out/);
    });

    it('bounds many slow guardrails on one node by the check budget', () => {
      const started = performance.now();
      const result = runAllGuardrails(Array.from({ length: 20 }, () => spec('warn')), context, discardEvents);
      // 20 timeouts would take 2 s; the per-check budget stops them at about 0.5 s.
      expect(elapsedSince(started)).toBeLessThan(BOUND_MS);
      expect(result.allowed).toBe(true);
    });

    it('bounds every check of one execution together when the checks share the execution matcher', () => {
      const regexMatcher = executionRegexMatcher();
      const started = performance.now();
      // 40 checks of 3 slow guardrails would spend 40 × 300 ms alone, and 40 × 500 ms under
      // per-check budgets; one shared execution budget stops all of them at about 2 s.
      for (let node = 0; node < 40; node += 1) {
        runAllGuardrails(Array.from({ length: 3 }, () => spec('warn')), { ...context, nodeId: `n${node}`, regexMatcher }, discardEvents);
      }
      expect(elapsedSince(started)).toBeLessThan(3_000);
      const events: unknown[] = [];
      runAllGuardrails([spec('block')], { ...context, regexMatcher }, { publish: (event) => events.push(event) });
      expect(JSON.stringify(events)).toMatch(/regex time budget of \d+ ms exhausted/);
    });
  });
});
