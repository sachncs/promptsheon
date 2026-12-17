import { describe, expect, it } from 'vitest';
import { DEFAULT_CANARY_LIVE_SAMPLE_RATE } from '@promptsheon/shared';
import {
  compareLiveTraffic,
  describeLiveComparison,
  liveSampleDraw,
  liveSampleOf,
  MIN_STABLE_LIVE_SAMPLES,
  type SampledRelease,
} from '../src/application/canary-live-traffic.js';
import type { LiveArm, LiveOutcome } from '../src/repos/canary-live-score.js';

const STABLE: SampledRelease = { id: 'stable', canaryPercent: 0 };
const CANARY: SampledRelease = { id: 'canary', canaryPercent: 30, canaryOf: 'stable', segmentExpr: 'user == "beta"', liveSampleRate: 1 };

/** `count` scores of one arm and outcome, at no cost. */
function scores(arm: LiveArm, outcome: LiveOutcome, count: number): Array<{ arm: LiveArm; outcome: LiveOutcome; costUsd: number }> {
  return Array.from({ length: count }, () => ({ arm, outcome, costUsd: 0 }));
}

describe('live-traffic sampling', () => {
  it('draws the same number for the same run every time, within [0, 1)', () => {
    const draws = Array.from({ length: 200 }, (_, index) => liveSampleDraw(`execution-${index}`));
    expect(Array.from({ length: 200 }, (_, index) => liveSampleDraw(`execution-${index}`))).toEqual(draws);
    expect(draws.every((draw) => draw >= 0 && draw < 1)).toBe(true);
    expect(new Set(draws).size).toBe(200);
  });

  it('samples close to the default one run in twenty', () => {
    const runs = 4000;
    const pool = [STABLE, { ...CANARY, liveSampleRate: DEFAULT_CANARY_LIVE_SAMPLE_RATE }];
    let drawn = 0;
    for (let index = 0; index < runs; index++) {
      if (liveSampleOf(pool, 'canary', { userId: 'beta' }, `run-${index}`)) drawn++;
    }
    expect(DEFAULT_CANARY_LIVE_SAMPLE_RATE).toBe(0.05);
    expect(drawn / runs).toBeGreaterThan(0.04);
    expect(drawn / runs).toBeLessThan(0.06);
  });

  it('puts a run the canary served on its canary arm', () => {
    expect(liveSampleOf([STABLE, CANARY], 'canary', { userId: 'beta' }, 'run-1')).toEqual({ canaryReleaseId: 'canary', arm: 'canary' });
  });

  it('puts a stable run on the stable arm only when the request is in the canary\'s segment', () => {
    expect(liveSampleOf([STABLE, CANARY], 'stable', { userId: 'beta' }, 'run-1')).toEqual({ canaryReleaseId: 'canary', arm: 'stable' });
    expect(liveSampleOf([STABLE, CANARY], 'stable', { userId: 'someone-else' }, 'run-1')).toBeNull();
    expect(liveSampleOf([STABLE, { ...CANARY, segmentExpr: null }], 'stable', {}, 'run-1')).toEqual({ canaryReleaseId: 'canary', arm: 'stable' });
  });

  it('draws a run only below its canary\'s rate, and nothing without a canary or a picked release', () => {
    const draw = liveSampleDraw('run-7');
    expect(liveSampleOf([STABLE, { ...CANARY, liveSampleRate: draw }], 'canary', {}, 'run-7')).toBeNull();
    expect(liveSampleOf([STABLE, { ...CANARY, liveSampleRate: Math.min(1, draw + 1e-9) }], 'canary', {}, 'run-7')).not.toBeNull();
    expect(liveSampleOf([STABLE, { ...CANARY, liveSampleRate: 0 }], 'canary', {}, 'run-7')).toBeNull();
    expect(liveSampleOf([STABLE, { ...CANARY, liveSampleRate: undefined }], 'canary', {}, 'run-7')).toBeNull();
    expect(liveSampleOf([STABLE], 'stable', {}, 'run-7')).toBeNull();
    expect(liveSampleOf([STABLE, CANARY], null, {}, 'run-7')).toBeNull();
  });
});

describe('live-traffic comparison', () => {
  it(`tests nothing until the stable arm has ${MIN_STABLE_LIVE_SAMPLES} scored runs and the canary one`, () => {
    const short = compareLiveTraffic([...scores('stable', 'pass', MIN_STABLE_LIVE_SAMPLES - 1), ...scores('canary', 'fail', 20)]);
    expect(short).toMatchObject({ decision: 'insufficient-baseline', baselinePassRate: null, sequential: null });
    expect(compareLiveTraffic(scores('stable', 'pass', 50))).toMatchObject({ decision: 'insufficient-baseline' });
    expect(describeLiveComparison(short)).toBe('too few scored live runs to compare (canary 0/20 passed, stable 9/9; at least 10 stable needed)');
  });

  it('calls a canary that fails where the stable release passes regressed', () => {
    const comparison = compareLiveTraffic([...scores('stable', 'pass', 20), ...scores('canary', 'fail', 6)]);
    expect(comparison.decision).toBe('regressed');
    expect(comparison.baselinePassRate).toBeCloseTo(21 / 22, 10);
    expect(comparison.sequential?.observations).toBeLessThanOrEqual(6);
    expect(describeLiveComparison(comparison)).toMatch(/^live traffic: sequential test regressed after \d+ canary runs against a 0\.955 stable baseline \(canary 0\/6 passed, stable 20\/20\)$/);
  });

  it('calls a canary that passes as the stable release does healthy, and keeps collecting while it cannot tell', () => {
    expect(compareLiveTraffic([...scores('stable', 'pass', 20), ...scores('canary', 'pass', 40)]).decision).toBe('healthy');
    expect(compareLiveTraffic([...scores('stable', 'pass', 20), ...scores('canary', 'pass', 1)]).decision).toBe('continue');
  });

  it('counts errored and unscored samples, and their cost, but never tests them', () => {
    const comparison = compareLiveTraffic([
      ...scores('stable', 'pass', 10),
      ...scores('stable', 'error', 30),
      ...scores('canary', 'unscored', 30),
      { arm: 'canary', outcome: 'pass', costUsd: 0.25 },
      { arm: 'canary', outcome: 'error', costUsd: 0.5 },
    ]);
    expect(comparison.stable).toEqual({ scored: 10, passed: 10, errored: 30, unscored: 0, costUsd: 0 });
    expect(comparison.canary).toEqual({ scored: 1, passed: 1, errored: 1, unscored: 30, costUsd: 0.75 });
    expect(comparison.sequential?.observations).toBe(1);
  });

  it('gives the same decision for the same scores', () => {
    const input = [...scores('stable', 'pass', 12), ...scores('stable', 'fail', 3), ...scores('canary', 'fail', 3), ...scores('canary', 'pass', 2)];
    expect(compareLiveTraffic(input)).toEqual(compareLiveTraffic(input));
  });
});
