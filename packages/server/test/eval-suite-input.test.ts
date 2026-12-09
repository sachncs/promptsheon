import { describe, expect, it } from 'vitest';
import { CreateSuiteSchema, RunSuiteSchema } from '../src/routes/eval-suite.js';

describe('evaluation suite run input limits', () => {
  it('rejects more than 100 trials', () => {
    const result = RunSuiteSchema.safeParse({
      trials: Array.from({ length: 101 }, (_, index) => ({ caseId: `case-${index}`, output: 'ok' })),
    });
    expect(result.success).toBe(false);
  });

  it('rejects oversized trial output', () => {
    const result = RunSuiteSchema.safeParse({
      trials: [{ caseId: 'case-1', output: 'x'.repeat(100_001) }],
    });
    expect(result.success).toBe(false);
  });

  it('requires at least one trial instead of grading an invented one', () => {
    expect(RunSuiteSchema.safeParse({}).success).toBe(false);
    expect(RunSuiteSchema.safeParse({ trials: [] }).success).toBe(false);
    expect(RunSuiteSchema.safeParse({ trials: [{ caseId: 'case-1', output: 'ok' }] }).success).toBe(true);
  });

  it('rejects a grader regex that can backtrack catastrophically when the suite is written', () => {
    const suite = (pattern: string) => CreateSuiteSchema.safeParse({
      capabilityId: 'cap-1',
      name: 'suite',
      initialGraders: [{ name: 'match', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern, field: 'output' } }],
    });
    expect(suite('(a+)+$').success).toBe(false);
    expect(suite('refund (issued|approved)').success).toBe(true);
  });
});
