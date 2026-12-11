import { cohensKappa } from './pass-at-k.js';

/** Agreement with people below which a model judge's verdicts are not trusted. */
export const KAPPA_FLOOR = 0.6;

/** Human labels needed before agreement is measured at all. */
export const MIN_CALIBRATION_LABELS = 20;

/**
 * Whether grading uses a model judge, whose verdicts are trusted only once
 * calibrated against people. Rule-based graders need no calibration.
 */
export function usesModelJudge(graders: ReadonlyArray<{ kind: string }>): boolean {
  return graders.some((grader) => grader.kind === 'llm_rubric');
}

/** One trial both a person and the judge decided. */
export interface CalibrationPair {
  human: boolean;
  judge: boolean;
}

/**
 * Whether a judge can be trusted: `insufficient` until enough labels cover
 * both verdicts from both raters, then `calibrated` at or above
 * {@link KAPPA_FLOOR} and `miscalibrated` below it.
 */
export type CalibrationStatus = 'insufficient' | 'calibrated' | 'miscalibrated';

/** How a judge's verdicts agree with people's on the same trials. */
export interface JudgeCalibration {
  status: CalibrationStatus;
  labels: number;
  /** Share of trials on which the judge and the person agreed. */
  agreement: number;
  /** Cohen's kappa, agreement beyond chance; null until it can be measured. */
  kappa: number | null;
}

/**
 * Measures a judge against human labels with Cohen's kappa, which discounts
 * the agreement two raters reach by chance. Kappa is only measured when
 * both the people and the judge used both verdicts: a judge that passes
 * everything agrees perfectly with people who passed everything, and says
 * nothing about whether it can tell good output from bad.
 */
export function assessJudgeCalibration(pairs: readonly CalibrationPair[]): JudgeCalibration {
  const labels = pairs.length;
  const agreement = labels === 0 ? 0 : pairs.filter((pair) => pair.human === pair.judge).length / labels;
  const varied = (values: boolean[]) => values.includes(true) && values.includes(false);
  if (labels < MIN_CALIBRATION_LABELS || !varied(pairs.map((pair) => pair.human)) || !varied(pairs.map((pair) => pair.judge))) {
    return { status: 'insufficient', labels, agreement, kappa: null };
  }
  const verdict = (passed: boolean) => (passed ? 'pass' : 'fail');
  const kappa = cohensKappa(pairs.map((pair) => verdict(pair.human)), pairs.map((pair) => verdict(pair.judge)));
  return { status: kappa >= KAPPA_FLOOR ? 'calibrated' : 'miscalibrated', labels, agreement, kappa };
}
