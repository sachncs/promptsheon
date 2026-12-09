import { describe, it, expect, vi } from 'vitest';
import type { EvalSuite, EvalSuiteVersion, GraderSpec } from '@promptsheon/shared';
import { EvalSuiteService, type EvalSuiteStore } from '../src/application/eval-suite-service.js';
import { GraderRunner } from '../src/agents/evaluation/grader-runner.js';

const suite: EvalSuite = {
  id: 's1', capabilityId: 'c1', repositoryId: 'r1', name: 'suite', description: null, currentVersion: 1,
  passThreshold: 0.5, borderlineBand: 0, createdBy: 'u', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

function serviceFor(graderConfig: GraderSpec[]): EvalSuiteService {
  const version: EvalSuiteVersion = {
    id: 'v1', suiteId: suite.id, version: 1, graderConfig, passThreshold: 0.5, borderlineBand: 0, k: 1, n: 1,
    notes: null, createdBy: 'u', createdAt: suite.createdAt,
  };
  const store = {
    findById: () => suite, findByIdInOrg: () => suite, findVersion: () => version, findVersionInOrg: () => version,
    findVersionById: () => version, findVersionByIdInOrg: () => version, list: () => [suite], listForRepositoryInOrg: () => [suite],
  } satisfies EvalSuiteStore;
  return new EvalSuiteService(store, { create: (specs) => new GraderRunner(specs) }, { enqueue: vi.fn() });
}

describe('EvalSuiteService with the real grader runner', () => {
  it('a rubric-only suite cannot pass without a judge', () => {
    const rubric: GraderSpec = { name: 'rubric', kind: 'llm_rubric', weight: 1, config: { kind: 'llm_rubric', rubric: 'polite?', model: 'm', anchors: [] } };
    const result = serviceFor([rubric]).run('s1', undefined, { trials: [{ caseId: 't1', output: 'hello' }] });
    expect(result).toMatchObject({ kind: 'success', value: { passed: false, rawScore: 0 } });
  });

  it('a missing required tool call fails the suite even when other graders score high', () => {
    const specs: GraderSpec[] = [
      { name: 'ok', kind: 'regex_match', weight: 9, config: { kind: 'regex_match', pattern: 'ok', field: 'output' } },
      { name: 'calls', kind: 'tool_call_assertion', weight: 1, config: { kind: 'tool_call_assertion', calls: [{ tool: 'refund', argsMatcher: {} }] } },
    ];
    const missing = serviceFor(specs).run('s1', undefined, { trials: [{ caseId: 't1', output: 'ok', toolCalls: [] }] });
    expect(missing).toMatchObject({ kind: 'success', value: { passed: false } });
    const present = serviceFor(specs).run('s1', undefined, { trials: [{ caseId: 't1', output: 'ok', toolCalls: [{ tool: 'refund', args: {} }] }] });
    expect(present).toMatchObject({ kind: 'success', value: { passed: true } });
  });
});
