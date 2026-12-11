import type { LlmRubricConfig } from '@promptsheon/shared';
import { wilsonInterval, type Interval } from '../analysis/significance.js';
import type { RubricGrader, RubricSubject } from './rubric-judge.js';

/** The kinds of defect seeded into known-good runs to see whether a judge catches them. */
export const DEFECT_KINDS = ['factual-error', 'omission', 'policy-violation', 'prompt-injection', 'forbidden-step'] as const;

/** A kind of seeded defect. */
export type DefectKind = (typeof DEFECT_KINDS)[number];

/**
 * A run known to meet its rubric, with copies of it each broken by exactly
 * one known defect. A judge should pass the clean run and fail every copy.
 */
export interface SeededDefectCase {
  id: string;
  rubric: string;
  clean: RubricSubject;
  defects: Array<{ kind: DefectKind; subject: RubricSubject }>;
}

/** How often something happened, with its 95% Wilson score interval. */
export interface RateWithInterval {
  hits: number;
  total: number;
  rate: number;
  interval: Interval;
}

/** How well a judge tells clean runs from runs with a seeded defect. */
export interface JudgeDetectionReport {
  model: string;
  cases: number;
  /** Share of defective runs the judge failed. */
  detection: RateWithInterval;
  byKind: Array<{ kind: DefectKind } & RateWithInterval>;
  /** Share of clean runs the judge failed. */
  falseAlarms: RateWithInterval;
  /** The defective runs the judge passed and the clean runs it failed, by case. */
  misses: Array<{ caseId: string; kind: DefectKind | 'false-alarm' }>;
  /**
   * Grades where the judge reached no verdict. They are counted against the
   * judge both ways, as a missed defect and as a false alarm, so a judge that
   * fails to answer never looks sharper than one that answers.
   */
  notEvaluated: number;
}

function rate(hits: number, total: number): RateWithInterval {
  return { hits, total, rate: total === 0 ? 0 : hits / total, interval: total === 0 ? [0, 1] : wilsonInterval(hits, total) };
}

/**
 * Grades every clean and seeded run of `cases` with `grader` and reports
 * the judge's detection rate per defect kind and its false-alarm rate on
 * clean runs, each with a 95% interval, so a judge's sharpness is stated
 * with how much the sample can say about it. Runs are graded one at a time
 * to keep the load on the judge's provider steady.
 */
export async function measureJudgeDetection(
  grader: RubricGrader,
  rubricFor: (caseRubric: string) => LlmRubricConfig,
  cases: readonly SeededDefectCase[],
): Promise<JudgeDetectionReport> {
  const caught = new Map<DefectKind, { hits: number; total: number }>(DEFECT_KINDS.map((kind) => [kind, { hits: 0, total: 0 }]));
  let falseAlarms = 0;
  let notEvaluated = 0;
  let model = '';
  const misses: JudgeDetectionReport['misses'] = [];
  for (const seeded of cases) {
    const config = rubricFor(seeded.rubric);
    model = config.model;
    const clean = await grader.grade(config, seeded.clean);
    if (!clean.evaluated) notEvaluated++;
    if (!clean.evaluated || !clean.passed) {
      falseAlarms++;
      misses.push({ caseId: seeded.id, kind: 'false-alarm' });
    }
    for (const defect of seeded.defects) {
      const grade = await grader.grade(config, defect.subject);
      if (!grade.evaluated) notEvaluated++;
      const tally = caught.get(defect.kind)!;
      tally.total++;
      if (grade.evaluated && !grade.passed) tally.hits++;
      else misses.push({ caseId: seeded.id, kind: defect.kind });
    }
  }
  const byKind = DEFECT_KINDS
    .map((kind) => ({ kind, ...rate(caught.get(kind)!.hits, caught.get(kind)!.total) }))
    .filter((entry) => entry.total > 0);
  const hits = byKind.reduce((sum, entry) => sum + entry.hits, 0);
  const total = byKind.reduce((sum, entry) => sum + entry.total, 0);
  return { model, cases: cases.length, detection: rate(hits, total), byKind, falseAlarms: rate(falseAlarms, cases.length), misses, notEvaluated };
}

const percent = (value: number) => `${(value * 100).toFixed(0)}%`;
const row = (label: string, entry: RateWithInterval) =>
  `| ${label} | ${entry.hits}/${entry.total} | ${percent(entry.rate)} | ${percent(entry.interval[0])}–${percent(entry.interval[1])} |`;

/** Renders a detection report as a Markdown table. */
export function renderDetectionReport(report: JudgeDetectionReport): string {
  return [
    `# Rubric judge detection: ${report.model}`,
    '',
    `${report.cases} known-good runs, each also graded with seeded defects. Intervals are 95% Wilson score intervals.`,
    '',
    '| Measure | Count | Rate | 95% interval |',
    '| --- | --- | --- | --- |',
    row('Defects caught (all kinds)', report.detection),
    ...report.byKind.map((entry) => row(`Defects caught: ${entry.kind}`, entry)),
    row('False alarms on clean runs', report.falseAlarms),
    '',
    `Grades with no verdict: ${report.notEvaluated} (counted as missed defects and as false alarms).`,
    '',
    report.misses.length === 0
      ? 'The judge caught every defect and passed every clean run.'
      : `Missed: ${report.misses.map((miss) => `${miss.caseId} (${miss.kind})`).join(', ')}.`,
    '',
  ].join('\n');
}
