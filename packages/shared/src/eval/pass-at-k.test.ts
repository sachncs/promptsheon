import { describe, expect, it } from 'vitest';
import { passAtK, passHatK } from './pass-at-k.js';

describe('pass@k and pass^k', () => {
  it('estimates single-draw chances as the pass rate', () => {
    expect(passAtK(5, 1, 1)).toBeCloseTo(0.2);
    expect(passHatK(5, 1, 1)).toBeCloseTo(0.2);
    expect(passAtK(10, 1, 7)).toBeCloseTo(0.7);
  });

  it('matches the closed forms for several draws', () => {
    // 1 - C(3,2)/C(5,2) = 1 - 3/10; C(2,2)/C(5,2) = 1/10.
    expect(passAtK(5, 2, 2)).toBeCloseTo(0.7);
    expect(passHatK(5, 2, 2)).toBeCloseTo(0.1);
    // Fewer failures than draws: some draw always passes.
    expect(passAtK(5, 3, 3)).toBe(1);
    // Fewer passes than draws: the draws can never all pass.
    expect(passHatK(5, 3, 2)).toBe(0);
  });

  it('agrees with an exhaustive count over every way to draw k trials', () => {
    const subsets = (n: number, k: number): number[][] => k === 0 ? [[]] : n < k ? [] : [
      ...subsets(n - 1, k - 1).map((subset) => [...subset, n - 1]),
      ...subsets(n - 1, k),
    ];
    for (const [n, k, c] of [[6, 2, 3], [7, 3, 4], [8, 4, 1], [6, 6, 6]] as const) {
      const draws = subsets(n, k);
      const passing = (index: number) => index < c;
      expect(passAtK(n, k, c)).toBeCloseTo(draws.filter((draw) => draw.some(passing)).length / draws.length);
      expect(passHatK(n, k, c)).toBeCloseTo(draws.filter((draw) => draw.every(passing)).length / draws.length);
    }
  });

  it('is never more than pass@k and falls as k grows', () => {
    for (let k = 1; k <= 6; k++) expect(passHatK(6, k, 4)).toBeLessThanOrEqual(passAtK(6, k, 4));
    expect(passHatK(10, 1, 8)).toBeGreaterThan(passHatK(10, 3, 8));
  });

  it.each([
    ['no trials', 0, 1, 0],
    ['k of zero', 5, 0, 2],
    ['k beyond n', 3, 4, 2],
    ['more passes than trials', 3, 1, 4],
    ['negative passes', 3, 1, -1],
    ['fractional counts', 3.5, 1, 1],
  ])('returns 0 when there is nothing to estimate from: %s', (_label, n, k, c) => {
    expect(passAtK(n, k, c)).toBe(0);
    expect(passHatK(n, k, c)).toBe(0);
  });
});
