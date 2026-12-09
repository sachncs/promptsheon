/** Agreement statistics between the LLM judge and human pass/fail labels. */

/** A human verdict on one judged output. */
export type HumanLabel = 'pass' | 'fail';

/** One line of `labels/to-label.jsonl`. */
export interface LabelRow {
  id: string;
  caseId: string;
  /** What the agent was asked. */
  input: string;
  /** What a correct output must contain. */
  rubric: string;
  output: string;
  judgeScore: number;
  judgePassed: boolean;
  judgeReasoning: string;
  /** Filled in by a human; `null` until then. */
  humanLabel: HumanLabel | null;
}

/** Judge-vs-human agreement. Rates are `undefined` when their denominator is zero. */
export interface Calibration {
  labeled: number;
  total: number;
  /** Human pass and judge pass. */
  truePositive: number;
  trueNegative: number;
  falsePositive: number;
  falseNegative: number;
  /** Share of human-pass outputs the judge passed. */
  tpr: number | undefined;
  /** Share of human-fail outputs the judge failed. */
  tnr: number | undefined;
  /** Cohen's kappa; `undefined` when chance agreement is total (one class only). */
  kappa: number | undefined;
}

const ratio = (numerator: number, denominator: number): number | undefined => (denominator === 0 ? undefined : numerator / denominator);

/** Computes the confusion matrix, TPR, TNR and Cohen's kappa over the labeled rows. */
export function calibrate(rows: readonly LabelRow[]): Calibration {
  const labeled = rows.filter((row) => row.humanLabel !== null);
  let truePositive = 0;
  let trueNegative = 0;
  let falsePositive = 0;
  let falseNegative = 0;
  for (const row of labeled) {
    const humanPass = row.humanLabel === 'pass';
    if (humanPass && row.judgePassed) truePositive += 1;
    else if (humanPass) falseNegative += 1;
    else if (row.judgePassed) falsePositive += 1;
    else trueNegative += 1;
  }
  const n = labeled.length;
  const observed = ratio(truePositive + trueNegative, n);
  const judgePass = (truePositive + falsePositive) / (n || 1);
  const humanPass = (truePositive + falseNegative) / (n || 1);
  const expected = judgePass * humanPass + (1 - judgePass) * (1 - humanPass);
  const kappa = observed === undefined || expected === 1 ? undefined : (observed - expected) / (1 - expected);
  return {
    labeled: n,
    total: rows.length,
    truePositive,
    trueNegative,
    falsePositive,
    falseNegative,
    tpr: ratio(truePositive, truePositive + falseNegative),
    tnr: ratio(trueNegative, trueNegative + falsePositive),
    kappa,
  };
}

const fmt = (value: number | undefined): string => (value === undefined ? 'n/a' : value.toFixed(3));

/** One-paragraph human-readable summary; kappa is reported as pending until labels exist. */
export function renderCalibration(result: Calibration): string {
  if (result.labeled === 0) return `kappa: pending (0 of ${result.total} outputs labeled). Fill humanLabel with "pass" or "fail" in evals/labels/to-label.jsonl.`;
  return [
    `labeled ${result.labeled} of ${result.total}`,
    `confusion (human x judge): TP ${result.truePositive}, FN ${result.falseNegative}, FP ${result.falsePositive}, TN ${result.trueNegative}`,
    `TPR ${fmt(result.tpr)}  TNR ${fmt(result.tnr)}  Cohen's kappa ${fmt(result.kappa)}`,
  ].join('\n');
}
