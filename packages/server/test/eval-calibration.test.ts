import { describe, expect, it } from 'vitest';
import { calibrate, renderCalibration, type LabelRow } from '../evals/calibration.js';
import { parseLabelRows } from '../evals/calibrate.js';

function row(judgePassed: boolean, humanLabel: LabelRow['humanLabel']): LabelRow {
  return { id: 'x#1', caseId: 'x', input: 'q', rubric: 'r', output: 'o', judgeScore: judgePassed ? 1 : 0, judgePassed, judgeReasoning: '', humanLabel };
}

describe('calibrate', () => {
  it('reports pending when nothing is labeled', () => {
    const result = calibrate([row(true, null), row(false, null)]);
    expect(result).toMatchObject({ labeled: 0, total: 2, kappa: undefined, tpr: undefined, tnr: undefined });
    expect(renderCalibration(result)).toContain('kappa: pending (0 of 2');
  });

  it('computes the confusion matrix, TPR, TNR and kappa', () => {
    // 4 labeled: TP 2, FN 1, FP 0, TN 1 -> observed 0.75; judge pass 0.5, human pass 0.75; expected 0.5
    const result = calibrate([row(true, 'pass'), row(true, 'pass'), row(false, 'pass'), row(false, 'fail'), row(true, null)]);
    expect(result).toMatchObject({ labeled: 4, truePositive: 2, falseNegative: 1, falsePositive: 0, trueNegative: 1 });
    expect(result.tpr).toBeCloseTo(2 / 3);
    expect(result.tnr).toBe(1);
    expect(result.kappa).toBeCloseTo(0.5);
  });

  it('is perfect for full agreement and undefined when only one class exists', () => {
    expect(calibrate([row(true, 'pass'), row(false, 'fail')]).kappa).toBe(1);
    expect(calibrate([row(true, 'pass'), row(true, 'pass')]).kappa).toBeUndefined();
  });
});

describe('parseLabelRows', () => {
  it('rejects a malformed row with its line number', () => {
    expect(() => parseLabelRows('{"id":"a"}\n')).toThrow(/line 1/);
  });
});
