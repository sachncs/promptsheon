/**
 * Statistical significance for A/B experiment pass-rates.
 *
 * Experiments here are small (often 5-30 cases per variant), so the module
 * favours methods that stay valid at small n:
 *
 *   - **Frequentist**: two-sided Fisher exact test on the 2x2 pass/fail
 *     table, Wilson score intervals per variant and a Newcombe hybrid-score
 *     interval for the difference. A pooled z-test is deliberately absent:
 *     it is anti-conservative at small n (3/3 vs 0/3 gives p ~ 0.014 while
 *     the exact p is 0.10).
 *
 *   - **Bayesian**: Beta(1 + passes, 1 + fails) posteriors sampled by Monte
 *     Carlo, giving P(A > B) and 95% credible intervals. The random stream is
 *     injectable and seeded by default so a report is reproducible.
 *
 * A variant pair with fewer than `minCases` conclusive cases in either arm is
 * reported as `inconclusive` rather than significant or not.
 */

/** Smallest per-variant sample for which a significance verdict is issued. */
export const DEFAULT_MIN_CASES = 5;

/** Default family-wise significance level. */
export const DEFAULT_ALPHA = 0.05;

/** Default number of posterior draws per variant pair. */
export const DEFAULT_BAYES_SAMPLES = 10_000;

/** Seed used when the caller does not supply one, so reports are reproducible. */
const DEFAULT_SEED = 0x5eed;

const Z_95 = 1.959964;

/**
 * Conclusive pass/fail counts for one variant. Cases that errored or were
 * borderline are excluded from `cases` and counted in `unscored`, so every
 * test below sees the same denominator.
 */
export interface VariantStats {
  label: string;
  /** Conclusive cases: `passes + fails`. */
  cases: number;
  passes: number;
  fails: number;
  /** `passes / cases`, or 0 with no conclusive cases. */
  passRate: number;
  /** Cases excluded as error or borderline. */
  unscored: number;
}

/** Closed interval `[low, high]`. */
export type Interval = [number, number];

/** Outcome of one pairwise comparison. */
type PairVerdict = 'significant' | 'not_significant' | 'inconclusive';

interface PairwiseSignificance {
  a: string;
  b: string;
  /** Two-sided Fisher exact p-value for equal pass-rates. */
  pValue: number;
  /** `passRate(a) - passRate(b)`. */
  meanDiff: number;
  /** 95% Newcombe hybrid-score interval for `meanDiff`. */
  diffCi95: Interval;
  /** 95% Wilson interval for variant `a`'s pass-rate. */
  intervalA: Interval;
  /** 95% Wilson interval for variant `b`'s pass-rate. */
  intervalB: Interval;
  /** `inconclusive` when either arm has fewer than `minCases` conclusive cases. */
  verdict: PairVerdict;
  /** True only when `verdict === 'significant'` at the Bonferroni-adjusted alpha. */
  significant: boolean;
}

/**
 * Monte Carlo summary of two variants: the probability that A beats B and a 95% credible interval
 * on each pass-rate.
 */
export interface BayesianSummary {
  /** P(A > B) estimated from posterior draws. */
  probABeatsB: number;
  /** 95% credible interval on pass-rate for variant A. */
  credibleIntervalA: Interval;
  /** 95% credible interval on pass-rate for variant B. */
  credibleIntervalB: Interval;
}

type ReportVerdict = 'winner' | 'no_difference' | 'inconclusive';

/**
 * Full statistical comparison of an experiment: per-variant counts, pairwise tests, Bayesian
 * summaries, the winner (if one is justified), a verdict and the Bonferroni-adjusted alpha.
 */
export interface SignificanceReport {
  variants: VariantStats[];
  /** Pairs (i, j) for i<j. */
  pairwise: PairwiseSignificance[];
  bayesian: Array<BayesianSummary & { a: string; b: string }>;
  winner: string | null;
  /** `inconclusive` when any compared arm is below `minCases`. */
  verdict: ReportVerdict;
  /** Variant labels ranked by pass-rate desc. */
  ranking: string[];
  /** True when at least one pair is significant. */
  anySignificant: boolean;
  /** Per-comparison alpha after Bonferroni correction across all pairs. */
  alphaAdjusted: number;
  minCases: number;
}

/** Source of uniform random numbers in [0, 1). */
export type RandomSource = () => number;

/** Deterministic uniform generator (mulberry32) for reproducible Monte Carlo. */
export function createSeededRandom(seed: number): RandomSource {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Wilson score interval for `passes` out of `total`; `[0, 1]` when `total` is 0. */
export function wilsonInterval(passes: number, total: number, z: number = Z_95): Interval {
  if (total === 0) return [0, 1];
  const p = passes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/** Newcombe hybrid-score interval for `pA - pB`, built from the two Wilson intervals. */
export function newcombeDiffInterval(
  a: { passes: number; total: number },
  b: { passes: number; total: number },
): Interval {
  const pA = a.total === 0 ? 0 : a.passes / a.total;
  const pB = b.total === 0 ? 0 : b.passes / b.total;
  const [lA, uA] = wilsonInterval(a.passes, a.total);
  const [lB, uB] = wilsonInterval(b.passes, b.total);
  const diff = pA - pB;
  return [
    Math.max(-1, diff - Math.sqrt((pA - lA) ** 2 + (uB - pB) ** 2)),
    Math.min(1, diff + Math.sqrt((uA - pA) ** 2 + (pB - lB) ** 2)),
  ];
}

/** Natural log of `n!`, summed directly; inputs here are experiment sizes, so this stays cheap. */
function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) sum += Math.log(i);
  return sum;
}

/**
 * Two-sided Fisher exact test for two pass/total samples: the sum of the
 * hypergeometric probabilities of every table (with the same margins) that is
 * no more likely than the observed one. Returns `null` when either sample is
 * empty.
 */
export function fisherExactTest(
  a: { passes: number; total: number },
  b: { passes: number; total: number },
): number | null {
  if (a.total === 0 || b.total === 0) return null;
  const totalAll = a.total + b.total;
  const passesAll = a.passes + b.passes;
  const logNumerators = logFactorial(a.total) + logFactorial(b.total) + logFactorial(passesAll) + logFactorial(totalAll - passesAll);
  const logDenominator = logFactorial(totalAll);
  const logProbability = (x: number): number =>
    logNumerators -
    logDenominator -
    (logFactorial(x) + logFactorial(a.total - x) + logFactorial(passesAll - x) + logFactorial(b.total - passesAll + x));

  const observed = logProbability(a.passes);
  const low = Math.max(0, passesAll - b.total);
  const high = Math.min(a.total, passesAll);
  let p = 0;
  for (let x = low; x <= high; x += 1) {
    const lp = logProbability(x);
    // Relative tolerance so tables tied with the observed one in exact
    // arithmetic are not dropped by floating-point noise.
    if (lp <= observed + 1e-9) p += Math.exp(lp);
  }
  return Math.min(1, p);
}

/** Beta(alpha, beta) draw as a ratio of two Gamma draws. */
function betaSample(alpha: number, beta: number, random: RandomSource): number {
  const x = gammaSample(alpha, random);
  const y = gammaSample(beta, random);
  return x / (x + y);
}

/** Gamma(shape, 1) draw by Marsaglia & Tsang's method. */
function gammaSample(shape: number, random: RandomSource): number {
  if (shape < 1) {
    return gammaSample(shape + 1, random) * Math.pow(random() || Number.MIN_VALUE, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let v: number;
    let x: number;
    do {
      x = standardNormal(random);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = random();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Box-Muller; one draw is used and the pair's second value discarded. */
function standardNormal(random: RandomSource): number {
  const u = random() || 1e-12;
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
}

/**
 * Bayesian summary: P(A > B) and 95% credible intervals via Monte Carlo.
 * Pass `random` to control the stream; the default is seeded with
 * {@link DEFAULT_SEED}.
 */
export function bayesianCompare(
  a: { passes: number; fails: number },
  b: { passes: number; fails: number },
  options: { samples?: number; random?: RandomSource } = {},
): BayesianSummary {
  const samples = options.samples ?? DEFAULT_BAYES_SAMPLES;
  const random = options.random ?? createSeededRandom(DEFAULT_SEED);
  let aWins = 0;
  const drawsA: number[] = [];
  const drawsB: number[] = [];
  for (let i = 0; i < samples; i += 1) {
    const pA = betaSample(1 + a.passes, 1 + a.fails, random);
    const pB = betaSample(1 + b.passes, 1 + b.fails, random);
    if (pA > pB) aWins += 1;
    drawsA.push(pA);
    drawsB.push(pB);
  }
  // Numeric comparator: the default sort is lexicographic and mis-orders
  // values that stringify in exponent form.
  drawsA.sort((x, y) => x - y);
  drawsB.sort((x, y) => x - y);
  return {
    probABeatsB: aWins / samples,
    credibleIntervalA: [quantile(drawsA, 0.025), quantile(drawsA, 0.975)],
    credibleIntervalB: [quantile(drawsB, 0.025), quantile(drawsB, 0.975)],
  };
}

/** Options for {@link buildSignificanceReport}. */
export interface SignificanceOptions {
  /** Family-wise significance level (default {@link DEFAULT_ALPHA}). */
  alpha?: number;
  bayesSamples?: number;
  /** Minimum conclusive cases per arm for a verdict (default {@link DEFAULT_MIN_CASES}). */
  minCases?: number;
  /** Seed for the Bayesian stream (default {@link DEFAULT_SEED}); ignored when `random` is given. */
  seed?: number;
  random?: RandomSource;
}

/**
 * Build the full significance report for an experiment from per-variant
 * conclusive counts. Returns null when no variant has any observation.
 *
 * The alpha is Bonferroni-corrected across all pairs. A winner needs the
 * strictly highest pass-rate and a significant result against every other
 * variant; a tie at the top or any under-sampled comparison yields no winner,
 * and the latter reports `inconclusive`. A variant with no conclusive case also
 * blocks a winner and reports `inconclusive`.
 */
export function buildSignificanceReport(
  variants: VariantStats[],
  options: SignificanceOptions = {},
): SignificanceReport | null {
  const observed = variants.filter((v) => v.cases > 0);
  if (observed.length === 0) return null;

  const alpha = options.alpha ?? DEFAULT_ALPHA;
  const bayesSamples = options.bayesSamples ?? DEFAULT_BAYES_SAMPLES;
  const minCases = options.minCases ?? DEFAULT_MIN_CASES;
  const random = options.random ?? createSeededRandom(options.seed ?? DEFAULT_SEED);
  const pairCount = (observed.length * (observed.length - 1)) / 2;
  const alphaAdjusted = alpha / Math.max(1, pairCount);

  const pairwise: PairwiseSignificance[] = [];
  const bayesian: Array<BayesianSummary & { a: string; b: string }> = [];
  for (let i = 0; i < observed.length; i += 1) {
    for (let j = i + 1; j < observed.length; j += 1) {
      const va = observed[i]!;
      const vb = observed[j]!;
      const countsA = { passes: va.passes, total: va.cases };
      const countsB = { passes: vb.passes, total: vb.cases };
      const pValue = fisherExactTest(countsA, countsB)!;
      const verdict: PairVerdict =
        va.cases < minCases || vb.cases < minCases
          ? 'inconclusive'
          : pValue < alphaAdjusted
            ? 'significant'
            : 'not_significant';
      pairwise.push({
        a: va.label,
        b: vb.label,
        pValue,
        meanDiff: va.passRate - vb.passRate,
        diffCi95: newcombeDiffInterval(countsA, countsB),
        intervalA: wilsonInterval(va.passes, va.cases),
        intervalB: wilsonInterval(vb.passes, vb.cases),
        verdict,
        significant: verdict === 'significant',
      });
      bayesian.push({
        a: va.label,
        b: vb.label,
        ...bayesianCompare(
          { passes: va.passes, fails: va.fails },
          { passes: vb.passes, fails: vb.fails },
          { samples: bayesSamples, random },
        ),
      });
    }
  }

  const ranked = [...observed].sort((x, y) => y.passRate - x.passRate || x.label.localeCompare(y.label));
  const top = ranked[0]!;
  const tiedAtTop = ranked.length > 1 && ranked[1]!.passRate === top.passRate;
  const topPairs = pairwise.filter((p) => p.a === top.label || p.b === top.label);
  // A variant with no conclusive case (for example all errors) is unknown,
  // not beaten, so it blocks a winner instead of vanishing from the report.
  const hasUnknownVariant = variants.some((v) => v.cases === 0);
  const winner =
    !hasUnknownVariant && !tiedAtTop && topPairs.length > 0 && topPairs.every((p) => p.significant)
      ? top.label
      : null;
  const underSampled =
    hasUnknownVariant || observed.length < 2 || pairwise.some((p) => p.verdict === 'inconclusive');

  return {
    variants: observed,
    pairwise,
    bayesian,
    winner,
    verdict: winner ? 'winner' : underSampled ? 'inconclusive' : 'no_difference',
    ranking: ranked.map((v) => v.label),
    anySignificant: pairwise.some((p) => p.significant),
    alphaAdjusted,
    minCases,
  };
}
