import { describe, expect, it } from 'vitest';
import { pairedRegressionTest, sequentialRegressionTest } from './sequential.js';

const outcomes = (passes: number, fails: number): boolean[] => [...Array<boolean>(passes).fill(true), ...Array<boolean>(fails).fill(false)];

describe('sequentialRegressionTest', () => {
  it('stops on a clear regression after a handful of cases', () => {
    const result = sequentialRegressionTest(Array<boolean>(20).fill(false), 0.9);
    expect(result.decision).toBe('regressed');
    // Each failure adds ln(0.2 / 0.1) against the bound ln(0.9 / 0.05): the fifth crosses it.
    expect(result.observations).toBe(5);
  });

  it('stops healthy when the candidate keeps passing at the baseline rate', () => {
    const result = sequentialRegressionTest(Array<boolean>(200).fill(true), 0.9);
    expect(result.decision).toBe('healthy');
    expect(result.observations).toBeLessThan(40);
  });

  it('keeps collecting while the evidence is ambiguous', () => {
    expect(sequentialRegressionTest(outcomes(4, 1), 0.85).decision).toBe('continue');
    expect(sequentialRegressionTest([], 0.9)).toMatchObject({ decision: 'continue', observations: 0, logLikelihoodRatio: 0 });
  });

  it('uses Wald\'s bounds for the requested error rates', () => {
    const { upperBound, lowerBound } = sequentialRegressionTest([], 0.9, { alpha: 0.05, beta: 0.1, minimumDrop: 0.1 });
    expect(upperBound).toBeCloseTo(Math.log(0.9 / 0.05), 10);
    expect(lowerBound).toBeCloseTo(Math.log(0.1 / 0.95), 10);
  });

  it('stays finite at a perfect baseline, where a single failure is already decisive', () => {
    const result = sequentialRegressionTest([false], 1);
    expect(Number.isFinite(result.logLikelihoodRatio)).toBe(true);
    expect(result.decision).toBe('regressed');
    // A baseline smoothed from a finite sample, as callers should pass, needs more than one.
    expect(sequentialRegressionTest([false], 21 / 22).decision).toBe('continue');
  });

  it('holds its false-rollback rate near alpha on a candidate as good as the baseline', () => {
    // Deterministic pseudo-random outcomes at the baseline rate.
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    let rollbacks = 0;
    const trials = 2_000;
    for (let t = 0; t < trials; t++) {
      const run = Array.from({ length: 300 }, () => next() < 0.8);
      if (sequentialRegressionTest(run, 0.8).decision === 'regressed') rollbacks++;
    }
    expect(rollbacks / trials).toBeLessThan(0.07);
  });

  it('rejects options that make no test', () => {
    expect(() => sequentialRegressionTest([], 0.9, { alpha: 0, beta: 0.1, minimumDrop: 0.1 })).toThrow(RangeError);
    expect(() => sequentialRegressionTest([], 1.2)).toThrow(RangeError);
    expect(() => sequentialRegressionTest([], Number.NaN)).toThrow(RangeError);
  });
});

describe('pairedRegressionTest', () => {
  it('counts only the cases the two releases disagree on', () => {
    const result = pairedRegressionTest([
      { baseline: true, candidate: true },
      { baseline: false, candidate: false },
      { baseline: true, candidate: false },
      { baseline: false, candidate: true },
      { baseline: true, candidate: false },
    ]);
    expect(result).toMatchObject({ losses: 2, wins: 1 });
    // P(X >= 2), X ~ Bin(3, 1/2) = 4/8.
    expect(result.pValue).toBeCloseTo(0.5, 12);
  });

  it('gives strong evidence when the candidate loses every disagreement', () => {
    const pairs = Array.from({ length: 8 }, () => ({ baseline: true, candidate: false }));
    expect(pairedRegressionTest(pairs).pValue).toBeCloseTo(1 / 256, 12);
  });

  it('finds no evidence without disagreements', () => {
    expect(pairedRegressionTest([{ baseline: true, candidate: true }]).pValue).toBe(1);
    expect(pairedRegressionTest([]).pValue).toBe(1);
  });

  it('stays accurate for many cases', () => {
    const pairs = [
      ...Array.from({ length: 600 }, () => ({ baseline: true, candidate: false })),
      ...Array.from({ length: 600 }, () => ({ baseline: false, candidate: true })),
    ];
    // Symmetric: P(X >= n/2) = 1/2 + P(X = n/2)/2, a little over a half.
    const { pValue } = pairedRegressionTest(pairs);
    expect(pValue).toBeGreaterThan(0.5);
    expect(pValue).toBeLessThan(0.52);
  });
});
