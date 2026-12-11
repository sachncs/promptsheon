/**
 * Eval pass@k and pass^k, the unbiased estimators over `n` graded trials of
 * which `successes` passed (Chen et al., 2021):
 *
 * - pass@k: the chance that at least one of `k` trials drawn without
 *   replacement passes, `1 - C(n - c, k) / C(n, k)`.
 * - pass^k: the chance that all `k` such trials pass, `C(c, k) / C(n, k)`,
 *   the measure of an agent that must succeed every time.
 *
 * Both are 0 when there is nothing to estimate from: no trials, or `k`
 * outside `1..n`.
 */
export function passAtK(n: number, k: number, successes: number): number {
  if (!estimable(n, k, successes)) return 0;
  return 1 - binom(n - successes, k) / binom(n, k);
}

/** pass^k: the chance that `k` of the `n` trials, drawn without replacement, all pass. See {@link passAtK}. */
export function passHatK(n: number, k: number, successes: number): number {
  if (!estimable(n, k, successes)) return 0;
  return binom(successes, k) / binom(n, k);
}

function estimable(n: number, k: number, successes: number): boolean {
  return Number.isInteger(n) && Number.isInteger(k) && Number.isInteger(successes)
    && n > 0 && k >= 1 && k <= n && successes >= 0 && successes <= n;
}

function binom(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let res = 1;
  for (let i = 1; i <= k; i++) res = (res * (n - i + 1)) / i;
  return res;
}

/**
 * Cohen's kappa — pairwise inter-rater agreement. Inputs are two
 * categorical labels per item. Returns NaN on degenerate inputs.
 */
export function cohensKappa(a: string[], b: string[]): number {
  if (a.length !== b.length || a.length === 0) return NaN;
  const categories = new Set([...a, ...b]);
  const total = a.length;
  const observed = (() => {
    let same = 0;
    for (let i = 0; i < total; i++) if (a[i] === b[i]) same++;
    return same / total;
  })();
  const expected = (() => {
    let sum = 0;
    for (const c of categories) {
      const pa = a.filter((x) => x === c).length / total;
      const pb = b.filter((x) => x === c).length / total;
      sum += pa * pb;
    }
    return sum;
  })();
  if (expected === 1) return 1;
  return (observed - expected) / (1 - expected);
}

/**
 * Krippendorff's alpha — for nominal data.
 */
export function krippendorffAlpha(a: string[], b: string[]): number {
  const total = a.length;
  if (total === 0) return NaN;
  const all = [...a, ...b];
  const categories = new Set(all);
  let disagreementObs = 0;
  let disagreementExp = 0;
  let countPairs = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) disagreementObs += 1;
  }
  countPairs += a.length + b.length;
  for (const c of categories) {
    const pa = a.filter((x) => x === c).length;
    const pb = b.filter((x) => x === c).length;
    disagreementExp += Math.abs(pa - pb);
  }
  const norm = (countPairs * (countPairs - 1)) / 2;
  const obsNum = 2 * disagreementObs;
  const expNum = (norm > 0 ? disagreementExp / norm : 0) * countPairs;
  if (expNum === 0) return 1;
  return 1 - obsNum / expNum;
}
