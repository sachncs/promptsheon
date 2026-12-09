import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MIN_CASES,
  bayesianCompare,
  buildSignificanceReport,
  createSeededRandom,
  fisherExactTest,
  newcombeDiffInterval,
  wilsonInterval,
  type VariantStats,
} from '../src/analysis/significance.js';

function stats(label: string, passes: number, fails: number, unscored = 0): VariantStats {
  const cases = passes + fails;
  return { label, cases, passes, fails, passRate: cases === 0 ? 0 : passes / cases, unscored };
}

describe('fisherExactTest (reference values from scipy.stats.fisher_exact)', () => {
  it('3/3 vs 0/3 is p=0.1, not the z-test 0.014', () => {
    expect(fisherExactTest({ passes: 3, total: 3 }, { passes: 0, total: 3 })).toBeCloseTo(0.1, 10);
  });
  it('1/10 vs 11/14 is p=0.002759', () => {
    expect(fisherExactTest({ passes: 1, total: 10 }, { passes: 11, total: 14 })).toBeCloseTo(0.002759456, 8);
  });
  it('identical rates give p=1', () => {
    expect(fisherExactTest({ passes: 5, total: 10 }, { passes: 5, total: 10 })).toBeCloseTo(1, 10);
  });
  it('is symmetric in its arguments', () => {
    const forward = fisherExactTest({ passes: 7, total: 12 }, { passes: 2, total: 9 });
    const backward = fisherExactTest({ passes: 2, total: 9 }, { passes: 7, total: 12 });
    expect(forward).toBeCloseTo(backward!, 12);
  });
  it('handles all-pass and all-fail boundaries', () => {
    expect(fisherExactTest({ passes: 10, total: 10 }, { passes: 10, total: 10 })).toBeCloseTo(1, 10);
    expect(fisherExactTest({ passes: 0, total: 10 }, { passes: 0, total: 10 })).toBeCloseTo(1, 10);
  });
  it('returns null when either sample is empty', () => {
    expect(fisherExactTest({ passes: 0, total: 0 }, { passes: 3, total: 3 })).toBeNull();
    expect(fisherExactTest({ passes: 3, total: 3 }, { passes: 0, total: 0 })).toBeNull();
  });
});

describe('wilsonInterval and newcombeDiffInterval', () => {
  it('matches reference Wilson intervals', () => {
    const [low, high] = wilsonInterval(8, 10);
    expect(low).toBeCloseTo(0.4902, 3);
    expect(high).toBeCloseTo(0.9433, 3);
  });
  it('stays inside [0,1] and non-degenerate at the boundaries', () => {
    const [zeroLow, zeroHigh] = wilsonInterval(0, 5);
    expect(zeroLow).toBe(0);
    expect(zeroHigh).toBeCloseTo(0.4345, 3);
    const [allLow, allHigh] = wilsonInterval(5, 5);
    expect(allLow).toBeCloseTo(0.5655, 3);
    expect(allHigh).toBe(1);
  });
  it('is the full range with no data', () => {
    expect(wilsonInterval(0, 0)).toEqual([0, 1]);
  });
  it('matches the Newcombe (1998) 56/70 vs 48/80 example', () => {
    const [low, high] = newcombeDiffInterval({ passes: 56, total: 70 }, { passes: 48, total: 80 });
    expect(low).toBeCloseTo(0.0524, 3);
    expect(high).toBeCloseTo(0.3339, 3);
  });
});

describe('bayesianCompare', () => {
  it('P(A>B) ~0.5 when rates are equal', () => {
    const b = bayesianCompare({ passes: 50, fails: 50 }, { passes: 50, fails: 50 }, { samples: 5000 });
    expect(b.probABeatsB).toBeGreaterThan(0.4);
    expect(b.probABeatsB).toBeLessThan(0.6);
  });
  it('P(A>B) is high when A dominates', () => {
    const b = bayesianCompare({ passes: 90, fails: 10 }, { passes: 30, fails: 70 }, { samples: 5000 });
    expect(b.probABeatsB).toBeGreaterThan(0.99);
  });
  it('credible interval brackets the true rate', () => {
    const b = bayesianCompare({ passes: 50, fails: 50 }, { passes: 50, fails: 50 }, { samples: 5000 });
    expect(b.credibleIntervalA[0]).toBeGreaterThan(0.2);
    expect(b.credibleIntervalA[0]).toBeLessThan(0.5);
    expect(b.credibleIntervalA[1]).toBeGreaterThan(0.5);
    expect(b.credibleIntervalA[1]).toBeLessThan(0.8);
  });
  it('is reproducible by default and with an injected seeded source', () => {
    const run = () => bayesianCompare({ passes: 4, fails: 6 }, { passes: 7, fails: 3 }, { samples: 500 });
    expect(run()).toEqual(run());
    const seeded = (seed: number) =>
      bayesianCompare({ passes: 4, fails: 6 }, { passes: 7, fails: 3 }, { samples: 500, random: createSeededRandom(seed) });
    expect(seeded(1)).toEqual(seeded(1));
    expect(seeded(1)).not.toEqual(seeded(2));
  });
  it('orders extreme (exponent-form) draws numerically so intervals stay ordered', () => {
    // Beta(1, 2000) draws are mostly ~1e-4..1e-7, where lexicographic sort misorders values.
    const b = bayesianCompare({ passes: 0, fails: 2000 }, { passes: 0, fails: 2000 }, { samples: 2000 });
    expect(b.credibleIntervalA[0]).toBeLessThan(b.credibleIntervalA[1]);
    expect(b.credibleIntervalA[1]).toBeLessThan(0.01);
  });
});

describe('createSeededRandom', () => {
  it('yields values in [0,1) deterministically per seed', () => {
    const a = createSeededRandom(7);
    const b = createSeededRandom(7);
    for (let i = 0; i < 100; i += 1) {
      const value = a();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
      expect(value).toBe(b());
    }
  });
});

describe('buildSignificanceReport', () => {
  const options = { bayesSamples: 500 };

  it('returns null when no variant has conclusive observations', () => {
    expect(buildSignificanceReport([stats('a', 0, 0, 4), stats('b', 0, 0)])).toBeNull();
  });

  it('is inconclusive for 3/3 vs 0/3 (below the minimum sample)', () => {
    const report = buildSignificanceReport([stats('a', 3, 0), stats('b', 0, 3)], options)!;
    expect(DEFAULT_MIN_CASES).toBeGreaterThan(3);
    expect(report.pairwise[0]).toMatchObject({ verdict: 'inconclusive', significant: false });
    expect(report.pairwise[0]?.pValue).toBeCloseTo(0.1, 10);
    expect(report.winner).toBeNull();
    expect(report.verdict).toBe('inconclusive');
  });

  it('declares a winner for a clear difference at adequate n', () => {
    const report = buildSignificanceReport([stats('control', 5, 15), stats('treatment', 18, 2)], options)!;
    expect(report.winner).toBe('treatment');
    expect(report.verdict).toBe('winner');
    expect(report.anySignificant).toBe(true);
    expect(report.ranking).toEqual(['treatment', 'control']);
    expect(report.pairwise[0]?.diffCi95[1]).toBeLessThan(0);
  });

  it('reports no_difference (not a winner) for close rates at adequate n', () => {
    const report = buildSignificanceReport([stats('a', 51, 49), stats('b', 49, 51)], options)!;
    expect(report.winner).toBeNull();
    expect(report.anySignificant).toBe(false);
    expect(report.verdict).toBe('no_difference');
  });

  it('honours a custom minimum sample size', () => {
    const data = [stats('a', 5, 0), stats('b', 0, 5)];
    expect(buildSignificanceReport(data, options)!.pairwise[0]?.pValue).toBeCloseTo(0.0079, 3);
    expect(buildSignificanceReport(data, options)!.winner).toBe('a');
    const strict = buildSignificanceReport(data, { ...options, minCases: 6 })!;
    expect(strict.winner).toBeNull();
    expect(strict.verdict).toBe('inconclusive');
  });

  it('does not pick a winner when the top pass-rates are tied', () => {
    const report = buildSignificanceReport([stats('a', 20, 0), stats('b', 20, 0), stats('c', 0, 20)], options)!;
    expect(report.winner).toBeNull();
    expect(report.ranking).toEqual(['a', 'b', 'c']);
  });

  it('requires the winner to beat every other variant, with Bonferroni-adjusted alpha', () => {
    const report = buildSignificanceReport([stats('a', 15, 5), stats('b', 13, 7), stats('c', 4, 16)], { ...options, alpha: 0.05 })!;
    expect(report.alphaAdjusted).toBeCloseTo(0.05 / 3, 10);
    // a vs b is not significant, so a is not a clear winner even though a vs c is.
    expect(report.winner).toBeNull();
  });

  it('handles three clearly separated variants', () => {
    const report = buildSignificanceReport([stats('a', 10, 10), stats('b', 18, 2), stats('c', 2, 18)], options)!;
    expect(report.pairwise).toHaveLength(3);
    expect(report.bayesian).toHaveLength(3);
    expect(report.ranking).toEqual(['b', 'a', 'c']);
    expect(report.winner).toBe('b');
  });

  it('is deterministic for the same input', () => {
    const data = [stats('a', 6, 4), stats('b', 9, 1)];
    expect(buildSignificanceReport(data, options)).toEqual(buildSignificanceReport(data, options));
  });

  it('does not name a winner while a variant has no conclusive cases', () => {
    // An all-error arm is unknown, not beaten.
    const report = buildSignificanceReport([stats('control', 0, 0, 12), stats('a', 18, 2), stats('b', 3, 17)], options)!;
    expect(report.winner).toBeNull();
    expect(report.verdict).toBe('inconclusive');
  });
});

describe('fisherExactTest at large n', () => {
  it('stays fast and valid for thousands of cases per arm', () => {
    const started = Date.now();
    const p = fisherExactTest({ passes: 2600, total: 5000 }, { passes: 2400, total: 5000 })!;
    expect(p).toBeLessThan(0.001);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
