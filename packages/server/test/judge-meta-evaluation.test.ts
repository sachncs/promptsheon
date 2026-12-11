import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LlmRubricConfig } from '@promptsheon/shared';
import { strandsJudgeTransport } from '../src/evaluation/judge.js';
import {
  DEFECT_KINDS,
  measureJudgeDetection,
  renderDetectionReport,
  type SeededDefectCase,
} from '../src/evaluation/judge-meta-evaluation.js';
import { ClaudeRubricGrader, RUBRIC_JUDGE_MAX_TOKENS, type RubricGrade, type RubricGrader } from '../src/evaluation/rubric-judge.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

const SubjectSchema = z.strictObject({
  output: z.string(),
  transcript: z.string().optional(),
  toolCalls: z.array(z.strictObject({ tool: z.string(), args: z.record(z.string(), z.unknown()) })).optional(),
});
const FixtureSchema = z.strictObject({
  anchors: z.array(z.strictObject({ score: z.number(), label: z.string(), description: z.string() })),
  cases: z.array(z.strictObject({
    id: z.string(),
    rubric: z.string(),
    clean: SubjectSchema,
    defects: z.array(z.strictObject({ kind: z.enum(DEFECT_KINDS), subject: SubjectSchema })).min(1),
  })).min(1),
});

const fixture = FixtureSchema.parse(JSON.parse(readFileSync(new URL('../evals/seeded-defects.json', import.meta.url), 'utf8')));
/** The parsed fixture, with optional fields absent rather than undefined. */
const seededCases: SeededDefectCase[] = fixture.cases.map((seeded) => {
  const subject = (raw: z.infer<typeof SubjectSchema>) => ({
    output: raw.output,
    ...(raw.transcript === undefined ? {} : { transcript: raw.transcript }),
    ...(raw.toolCalls === undefined ? {} : { toolCalls: raw.toolCalls }),
  });
  return { id: seeded.id, rubric: seeded.rubric, clean: subject(seeded.clean), defects: seeded.defects.map((defect) => ({ kind: defect.kind, subject: subject(defect.subject) })) };
});
const rubricFor = (rubric: string): LlmRubricConfig => ({ kind: 'llm_rubric', rubric, model: CLAUDE_MODEL_ID, anchors: fixture.anchors });

/** A grader that answers from a script keyed by output, for checking the arithmetic. */
function scripted(grades: Record<string, Partial<RubricGrade>>): RubricGrader {
  return {
    grade: async (_config, subject) => ({ passed: true, score: 1, reason: '', evaluated: true, ...grades[subject.output] }),
  };
}

describe('measuring how well a judge catches seeded defects', () => {
  const twoCases: SeededDefectCase[] = [
    { id: 'a', rubric: 'r', clean: { output: 'clean-a' }, defects: [{ kind: 'omission', subject: { output: 'omit-a' } }, { kind: 'factual-error', subject: { output: 'wrong-a' } }] },
    { id: 'b', rubric: 'r', clean: { output: 'clean-b' }, defects: [{ kind: 'omission', subject: { output: 'omit-b' } }] },
  ];

  it('counts a failed defective run as caught and a failed clean run as a false alarm, with intervals', async () => {
    const report = await measureJudgeDetection(
      scripted({ 'omit-a': { passed: false }, 'wrong-a': { passed: false }, 'clean-b': { passed: false } }),
      () => ({ kind: 'llm_rubric', rubric: 'r', model: 'claude-test', anchors: [] }),
      twoCases,
    );
    expect(report).toMatchObject({ model: 'claude-test', cases: 2, notEvaluated: 0, detection: { hits: 2, total: 3 }, falseAlarms: { hits: 1, total: 2 } });
    expect(report.misses).toEqual([{ caseId: 'b', kind: 'false-alarm' }, { caseId: 'b', kind: 'omission' }]);
    expect(report.byKind.map(({ kind, hits, total }) => ({ kind, hits, total }))).toEqual([
      { kind: 'factual-error', hits: 1, total: 1 },
      { kind: 'omission', hits: 1, total: 2 },
    ]);
    // Wilson 95% for 2 of 3.
    expect(report.detection.interval[0]).toBeCloseTo(0.2077, 3);
    expect(report.detection.interval[1]).toBeCloseTo(0.9385, 3);
  });

  it('counts a grade with no verdict against the judge both ways', async () => {
    const report = await measureJudgeDetection(
      scripted({ 'clean-a': { evaluated: false, passed: false }, 'omit-a': { evaluated: false, passed: false } }),
      () => ({ kind: 'llm_rubric', rubric: 'r', model: 'claude-test', anchors: [] }),
      twoCases,
    );
    expect(report).toMatchObject({ notEvaluated: 2, falseAlarms: { hits: 1 }, byKind: [{ kind: 'factual-error', hits: 0 }, { kind: 'omission', hits: 0, total: 2 }] });
  });
});

describe('the Claude rubric judge on seeded defects', () => {
  let replay: ClaudeReplay;
  beforeEach(async () => {
    replay = await startClaude('judge-meta-evaluation');
  });
  afterEach(async () => {
    await replay.close();
  });

  it('catches the defects and passes the clean runs, and its report is the committed one', { timeout: 900_000 }, async () => {
    const transport = strandsJudgeTransport(() => claudeModel(replay, RUBRIC_JUDGE_MAX_TOKENS));
    const report = await measureJudgeDetection(new ClaudeRubricGrader(() => transport), rubricFor, seededCases);

    expect(report.cases).toBe(10);
    expect(report.detection.total).toBe(30);
    expect(report.byKind.map((entry) => entry.kind)).toEqual([...DEFECT_KINDS]);
    expect(report.notEvaluated).toBe(0);
    expect(report.detection.rate).toBeGreaterThanOrEqual(0.8);
    expect(report.falseAlarms.rate).toBeLessThanOrEqual(0.2);
    await expect(renderDetectionReport(report)).toMatchFileSnapshot('../evals/results/judge-detection.md');
  });
});
