/**
 * Statistical tests that decide whether a candidate release regressed from
 * the release it would replace, from pass/fail outcomes of graded cases.
 * Pure functions: identical outcomes always give the same decision.
 */

/** Error rates and effect size of a regression test. */
export interface RegressionTestOptions {
  /** Chance of calling a healthy candidate regressed (false rollback). */
  alpha: number;
  /** Chance of calling a regressed candidate healthy (missed regression). */
  beta: number;
  /** Drop in pass rate, from the baseline, that counts as a regression. */
  minimumDrop: number;
}

/** Defaults: 5% false rollbacks, 10% missed regressions, a 10-point drop. */
export const DEFAULT_REGRESSION_TEST: RegressionTestOptions = { alpha: 0.05, beta: 0.1, minimumDrop: 0.1 };

/** Outcome of a sequential test: stop and roll back, stop and keep, or keep collecting outcomes. */
export type SequentialDecision = 'regressed' | 'healthy' | 'continue';

/** A sequential test's decision with the evidence behind it. */
export interface SequentialResult {
  decision: SequentialDecision;
  /** Log-likelihood ratio of "regressed" over "as good as the baseline". */
  logLikelihoodRatio: number;
  /** The ratio at or above which the candidate is regressed. */
  upperBound: number;
  /** The ratio at or below which the candidate is healthy. */
  lowerBound: number;
  observations: number;
}

/** Baseline pass rates are kept off 0 and 1, where one outcome would be infinitely informative. */
const RATE_FLOOR = 0.001;

/**
 * Wald's sequential probability ratio test on a candidate's pass/fail
 * outcomes, against H0: the pass rate equals `baselinePassRate`, and H1: it
 * is `minimumDrop` lower. Stops as soon as the evidence crosses a bound, so
 * a clear regression is caught after few cases while the error rates stay
 * `alpha` and `beta`. Throws on options that make no test.
 */
export function sequentialRegressionTest(
  outcomes: readonly boolean[],
  baselinePassRate: number,
  options: RegressionTestOptions = DEFAULT_REGRESSION_TEST,
): SequentialResult {
  const { alpha, beta, minimumDrop } = options;
  if (!(alpha > 0 && alpha < 1 && beta > 0 && beta < 1 && minimumDrop > 0 && minimumDrop < 1)) {
    throw new RangeError('alpha, beta and minimumDrop must each lie strictly between 0 and 1');
  }
  if (!(baselinePassRate >= 0 && baselinePassRate <= 1)) throw new RangeError('baselinePassRate must lie in [0, 1]');
  const p0 = Math.min(Math.max(baselinePassRate, RATE_FLOOR), 1 - RATE_FLOOR);
  // A baseline below the drop cannot fall by it; regression then means halving.
  const p1 = p0 - minimumDrop > 0 ? p0 - minimumDrop : p0 / 2;
  const passWeight = Math.log(p1 / p0);
  const failWeight = Math.log((1 - p1) / (1 - p0));
  const upperBound = Math.log((1 - beta) / alpha);
  const lowerBound = Math.log(beta / (1 - alpha));

  let ratio = 0;
  let observations = 0;
  for (const passed of outcomes) {
    ratio += passed ? passWeight : failWeight;
    observations++;
    if (ratio >= upperBound) return { decision: 'regressed', logLikelihoodRatio: ratio, upperBound, lowerBound, observations };
    if (ratio <= lowerBound) return { decision: 'healthy', logLikelihoodRatio: ratio, upperBound, lowerBound, observations };
  }
  return { decision: 'continue', logLikelihoodRatio: ratio, upperBound, lowerBound, observations };
}

/** One case graded for both the baseline and the candidate. */
export interface PairedOutcome {
  baseline: boolean;
  candidate: boolean;
}

/** Result of {@link pairedRegressionTest}. */
export interface PairedResult {
  /** Cases the baseline passed and the candidate failed. */
  losses: number;
  /** Cases the candidate passed and the baseline failed. */
  wins: number;
  /** One-sided p-value that the candidate is no worse than the baseline. */
  pValue: number;
}

/**
 * Exact one-sided McNemar test on the same cases graded for both releases.
 * Only cases where they disagree carry evidence; under "no worse" each is
 * equally likely to go either way, so the p-value is the chance of at least
 * `losses` of them going against the candidate. Pairing removes the
 * difficulty of individual cases, which unpaired pass rates cannot.
 */
export function pairedRegressionTest(pairs: readonly PairedOutcome[]): PairedResult {
  let losses = 0;
  let wins = 0;
  for (const pair of pairs) {
    if (pair.baseline && !pair.candidate) losses++;
    else if (!pair.baseline && pair.candidate) wins++;
  }
  return { losses, wins, pValue: binomialUpperTail(losses + wins, losses) };
}

/** P(X >= k) for X ~ Binomial(n, 1/2), summed in log space so large n stays exact enough. */
function binomialUpperTail(n: number, k: number): number {
  if (n === 0 || k <= 0) return 1;
  let logCoefficient = 0; // log C(n, 0)
  let tail = 0;
  for (let i = 0; i <= n; i++) {
    if (i > 0) logCoefficient += Math.log(n - i + 1) - Math.log(i);
    if (i >= k) tail += Math.exp(logCoefficient - n * Math.LN2);
  }
  return Math.min(1, tail);
}
