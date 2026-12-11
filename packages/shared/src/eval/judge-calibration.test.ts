import { describe, expect, it } from 'vitest';
import { assessJudgeCalibration, MIN_CALIBRATION_LABELS, type CalibrationPair } from './judge-calibration.js';

const pairs = (spec: Array<[human: boolean, judge: boolean, count: number]>): CalibrationPair[] =>
  spec.flatMap(([human, judge, count]) => Array.from({ length: count }, () => ({ human, judge })));

describe('assessJudgeCalibration', () => {
  it('calibrates a judge that agrees with people well beyond chance', () => {
    // 18 of 20 agree, balanced verdicts: kappa = (0.9 - 0.5) / 0.5 = 0.8.
    const result = assessJudgeCalibration(pairs([[true, true, 9], [false, false, 9], [true, false, 1], [false, true, 1]]));
    expect(result).toMatchObject({ status: 'calibrated', labels: 20, agreement: 0.9 });
    expect(result.kappa).toBeCloseTo(0.8, 12);
  });

  it('rejects a judge whose agreement is mostly chance', () => {
    // 14 of 20 agree but kappa = (0.7 - 0.5) / 0.5 = 0.4.
    const result = assessJudgeCalibration(pairs([[true, true, 7], [false, false, 7], [true, false, 3], [false, true, 3]]));
    expect(result.status).toBe('miscalibrated');
    expect(result.kappa).toBeCloseTo(0.4, 12);
  });

  it('refuses to measure before enough labels are in', () => {
    const result = assessJudgeCalibration(pairs([[true, true, 5], [false, false, 5]]));
    expect(result).toEqual({ status: 'insufficient', labels: 10, agreement: 1, kappa: null });
    expect(MIN_CALIBRATION_LABELS).toBe(20);
  });

  it('does not credit a judge that passes everything people also passed', () => {
    expect(assessJudgeCalibration(pairs([[true, true, 30]]))).toMatchObject({ status: 'insufficient', agreement: 1, kappa: null });
    // People varied but the judge never failed anything: it cannot discriminate.
    expect(assessJudgeCalibration(pairs([[true, true, 25], [false, true, 5]])).status).toBe('insufficient');
  });

  it('places the floor at 0.6', () => {
    // 16 of 20 agree, balanced: kappa = (0.8 - 0.5) / 0.5 = 0.6 exactly.
    expect(assessJudgeCalibration(pairs([[true, true, 8], [false, false, 8], [true, false, 2], [false, true, 2]])).status).toBe('calibrated');
  });
});
