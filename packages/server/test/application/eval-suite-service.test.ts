import { describe, expect, it, vi } from 'vitest';
import { EvalSuiteService, type EvalSuiteRunStore, type EvalTrial, type EvalSuiteStore, type GraderFactory } from '../../src/application/eval-suite-service.js';
import type { EvalSuite, EvalSuiteVersion } from '@promptsheon/shared';

const suite: EvalSuite = {
  id: 'suite-1',
  capabilityId: 'capability-1',
  repositoryId: 'repo-1',
  name: 'Quality suite',
  description: null,
  currentVersion: 1,
  passThreshold: 0.9,
  borderlineBand: 0.1,
  createdBy: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const version: EvalSuiteVersion = {
  id: 'version-1',
  suiteId: suite.id,
  version: 1,
  graderConfig: [],
  passThreshold: suite.passThreshold,
  borderlineBand: suite.borderlineBand,
  k: 1,
  n: 1,
  notes: null,
  createdBy: 'user-1',
  createdAt: suite.createdAt,
};

function dependencies() {
  const store: EvalSuiteStore = {
    findByIdInOrg: vi.fn((id, organizationId) => (id === suite.id && organizationId === 'org-a' ? suite : null)),
    findVersionInOrg: vi.fn((id, currentVersion, organizationId) =>
      id === suite.id && currentVersion === version.version && organizationId === 'org-a' ? version : null,
    ),
    findVersionByIdInOrg: vi.fn((id, organizationId) => id === version.id && organizationId === 'org-a' ? version : null),
    listForRepositoryInOrg: vi.fn((repositoryId, organizationId) =>
      repositoryId === suite.repositoryId && organizationId === 'org-a' ? [suite] : [],
    ),
  };
  const grader: GraderFactory = {
    create: vi.fn(() => ({
      run: vi.fn(async (trial: EvalTrial) => ({
        results: [{ evaluated: true }],
        weightedScore: trial.caseId === 'borderline' ? 0.85 : 1,
        passed: trial.caseId !== 'borderline',
      })),
    })),
  };
  const reviews = { enqueue: vi.fn() };
  return { store, grader, reviews };
}

/** A run store whose every write succeeds: each run is still running when it ends. */
function runStoreMock(): EvalSuiteRunStore {
  return {
    createRun: vi.fn(),
    addTrialResult: vi.fn(() => true),
    finishRun: vi.fn(() => true),
    failRun: vi.fn(() => true),
    cancelRun: vi.fn(() => true),
    interruptRun: vi.fn(() => true),
    heartbeatRun: vi.fn(() => true),
    isRunRunning: vi.fn(() => true),
    findRunInOrg: vi.fn(() => null),
    resumeRun: vi.fn(() => null),
    plannedCaseIds: vi.fn(() => null),
    suppliedTrialsInOrg: vi.fn(() => null),
    listTrialResults: vi.fn(() => []),
  };
}

describe('EvalSuiteService', () => {
  it('does not run a suite across organization boundaries', async () => {
    const deps = dependencies();
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);

    expect(await service.run(suite.id, 'org-b', { trials: [] })).toEqual({ kind: 'suite-not-found' });
    expect(deps.grader.create).not.toHaveBeenCalled();
  });

  it('selects the tenant-scoped version, calculates scores, and queues borderline trials', async () => {
    const deps = dependencies();
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);

    const result = await service.run('suite-1', 'org-a', {
      n: 2,
      k: 1,
      trials: [
        { caseId: 'passing', output: 'ok' },
        { caseId: 'borderline', output: 'needs review' },
      ],
    });

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') return;
    expect(result.value.rawScore).toBeCloseTo(0.925);
    expect(result.value.passAtK).toBe(0.5);
    expect(result.value.passHatK).toBe(0.5);
    expect(result.value.borderlineCount).toBe(1);
    const runId = result.value.runId;
    expect(runId).toMatch(/^run-/);
    expect(deps.reviews.enqueue).toHaveBeenCalledWith('borderline', suite.id, runId);
    expect(deps.store.findByIdInOrg).toHaveBeenCalledWith(suite.id, 'org-a');
    expect(deps.store.findVersionInOrg).toHaveBeenCalledWith(suite.id, suite.currentVersion, 'org-a');
  });

  it('returns a version error before invoking the grader', async () => {
    const deps = dependencies();
    vi.mocked(deps.store.findVersionInOrg).mockReturnValue(null);
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);

    expect(await service.run(suite.id, 'org-a', { trials: [{ caseId: 'case-1', output: 'ok' }] })).toEqual({ kind: 'version-not-found' });
    expect(deps.grader.create).not.toHaveBeenCalled();
  });

  it('persists a completed run and each trial when a run store is supplied', async () => {
    const deps = dependencies();
    const runStore = runStoreMock();
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews, runStore);

    const result = await service.run(suite.id, 'org-a', { trials: [{ caseId: 'case-1', output: 'ok' }] });

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') return;
    expect(runStore.createRun).toHaveBeenCalledWith(expect.objectContaining({ id: result.value.runId, suiteId: suite.id }));
    expect(runStore.addTrialResult).toHaveBeenCalledWith(expect.objectContaining({ runId: result.value.runId, caseId: 'case-1' }));
    expect(runStore.finishRun).toHaveBeenCalledWith(expect.objectContaining({ id: result.value.runId, passed: true }));
  });

  it('evaluates every repository suite through its current version', async () => {
    const deps = dependencies();
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);

    const result = await service.gate('repo-1', 'org-a', [{ caseId: 'passing', output: 'ok' }]);

    expect(result).toEqual({
      ok: true,
      score: 1,
      regressions: [],
      suites: [{ suiteId: suite.id, suiteName: suite.name, ok: true, rawScore: 1, threshold: suite.passThreshold }],
    });
    expect(deps.store.listForRepositoryInOrg).toHaveBeenCalledWith('repo-1', 'org-a');
  });

  it('fails the gate when any one suite regresses, and lists only that suite', async () => {
    const deps = dependencies();
    const strict: EvalSuite = { ...suite, id: 'suite-2', name: 'Strict suite', passThreshold: 0.95 };
    vi.mocked(deps.store.listForRepositoryInOrg).mockReturnValue([suite, strict]);
    // Each suite is graded against the threshold stored with its current version.
    vi.mocked(deps.store.findVersionInOrg).mockImplementation((id) => (id === strict.id ? { ...version, id: 'version-2', suiteId: strict.id, passThreshold: 0.95 } : version));
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);

    // Mean 0.925: clears 0.9, misses 0.95.
    const result = await service.gate('repo-1', 'org-a', [{ caseId: 'passing', output: 'ok' }, { caseId: 'borderline', output: 'meh' }]);

    expect(result.ok).toBe(false);
    expect(result.score).toBeCloseTo(0.925);
    expect(result.regressions.map((summary) => summary.suiteId)).toEqual(['suite-2']);
    expect(result.suites.map((summary) => summary.ok)).toEqual([true, false]);
  });

  it('grades a run and a gate at the threshold stored with the version, not a later suite setting', async () => {
    const deps = dependencies();
    // The suite was loosened after the version was cut; the version's 0.95 still decides.
    vi.mocked(deps.store.findByIdInOrg).mockReturnValue({ ...suite, passThreshold: 0.1 });
    vi.mocked(deps.store.listForRepositoryInOrg).mockReturnValue([{ ...suite, passThreshold: 0.1 }]);
    vi.mocked(deps.store.findVersionInOrg).mockReturnValue({ ...version, passThreshold: 0.95 });
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);
    const trials = [{ caseId: 'passing', output: 'ok' }, { caseId: 'borderline', output: 'meh' }];

    const run = await service.run(suite.id, 'org-a', { trials });
    expect(run).toMatchObject({ kind: 'success', value: { passed: false, passThreshold: 0.95 } });
    expect(await service.gate('repo-1', 'org-a', trials)).toMatchObject({ ok: false, suites: [{ threshold: 0.95 }] });
  });

  it('fails a gate on a suite whose model judge people have not calibrated, however it scores', async () => {
    const deps = dependencies();
    const judged: EvalSuiteVersion = {
      ...version,
      graderConfig: [{ name: 'tone', kind: 'llm_rubric', weight: 1, config: { kind: 'llm_rubric', rubric: 'r', model: 'claude-haiku-5-5', anchors: [] } }],
    };
    vi.mocked(deps.store.findVersionInOrg).mockReturnValue(judged);
    const trials = [{ caseId: 'passing', output: 'ok' }];
    const labels = (agree: number, disagree: number) => ({
      labelledTrialsInOrg: vi.fn(() => [
        ...Array.from({ length: agree }, (_, i) => ({ human: i % 2 === 0, judge: i % 2 === 0 })),
        ...Array.from({ length: disagree }, (_, i) => ({ human: i % 2 === 0, judge: i % 2 !== 0 })),
      ]),
    });

    const unlabelled = await new EvalSuiteService(deps.store, deps.grader, deps.reviews).gate('repo-1', 'org-a', trials);
    expect(unlabelled).toMatchObject({ ok: false, suites: [{ ok: false, rawScore: 1, judgeCalibration: 'insufficient' }] });
    const poor = await new EvalSuiteService(deps.store, deps.grader, deps.reviews, undefined, labels(12, 8)).gate('repo-1', 'org-a', trials);
    expect(poor).toMatchObject({ ok: false, suites: [{ judgeCalibration: 'miscalibrated' }] });
    const calibrated = await new EvalSuiteService(deps.store, deps.grader, deps.reviews, undefined, labels(18, 2)).gate('repo-1', 'org-a', trials);
    expect(calibrated).toMatchObject({ ok: true, suites: [{ ok: true, judgeCalibration: 'calibrated' }] });
  });

  it('fails a gate over no suites, and scores a gate by its weakest suite', async () => {
    const deps = dependencies();
    vi.mocked(deps.store.listForRepositoryInOrg).mockReturnValue([]);
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);
    expect(await service.gate('repo-1', 'org-a', [{ caseId: 'passing', output: 'ok' }])).toMatchObject({ ok: false, score: 0 });

    const missing: EvalSuite = { ...suite, id: 'suite-missing' };
    vi.mocked(deps.store.listForRepositoryInOrg).mockReturnValue([suite, missing]);
    vi.mocked(deps.store.findVersionInOrg).mockImplementation((id) => (id === missing.id ? null : version));
    expect((await service.gate('repo-1', 'org-a', [{ caseId: 'passing', output: 'ok' }])).score).toBe(0);
  });

  it('fails the gate for a suite whose current version is missing instead of skipping it', async () => {
    const deps = dependencies();
    vi.mocked(deps.store.findVersionInOrg).mockReturnValue(null);
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);

    const result = await service.gate('repo-1', 'org-a', [{ caseId: 'passing', output: 'ok' }]);

    expect(result.ok).toBe(false);
    expect(result.regressions).toEqual([{ suiteId: suite.id, suiteName: suite.name, ok: false, rawScore: 0, threshold: suite.passThreshold }]);
    expect(deps.grader.create).not.toHaveBeenCalled();
  });

  it('persists every supplied trial field and the grader result, and nothing it was not given', async () => {
    const deps = dependencies();
    const runStore = runStoreMock();
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews, runStore);
    const full: EvalTrial = {
      caseId: 'full',
      output: 'ok',
      transcript: 't',
      finalState: { done: true },
      toolCalls: [{ tool: 'search', args: { q: 'x' } }],
      referenceTranscript: 'r',
    };

    await service.run(suite.id, 'org-a', { trials: [full, { caseId: 'bare', output: 'ok' }] });

    const saved = vi.mocked(runStore.addTrialResult).mock.calls.map(([record]) => record);
    expect(saved[0]?.trial).toEqual(full);
    expect(saved[1]?.trial).toEqual({ caseId: 'bare', output: 'ok' });
    expect(saved[0]?.graderResult).toMatchObject({ results: [{ evaluated: true }], weightedScore: 1, passed: true });
    expect(runStore.createRun).toHaveBeenCalledWith(expect.objectContaining({ n: 2, k: 1 }));
  });

  it('records a run as failed when a grader throws', async () => {
    const deps = dependencies();
    vi.mocked(deps.grader.create).mockReturnValue({ run: async () => { throw new Error('grader exploded'); } });
    const runStore = runStoreMock();
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews, runStore);

    expect(await service.run(suite.id, 'org-a', { trials: [{ caseId: 'a', output: 'ok' }] }))
      .toEqual({ kind: 'failed', runId: expect.stringMatching(/^run-/), error: 'grader exploded' });
    expect(runStore.failRun).toHaveBeenCalledWith(expect.stringMatching(/^run-/), 'grader exploded', 1);
    expect(runStore.finishRun).not.toHaveBeenCalled();
  });

  it('queues for review exactly the trials within the borderline band, and counts only failing ones', async () => {
    const deps = dependencies();
    // Threshold 0.875 and band 0.125 are exact in binary, so the band edges are exact too.
    const scores: Record<string, { weightedScore: number; passed: boolean }> = {
      'edge-low': { weightedScore: 0.75, passed: false },
      'below-band': { weightedScore: 0.74, passed: false },
      'edge-high': { weightedScore: 1, passed: true },
    };
    vi.mocked(deps.grader.create).mockReturnValue({ run: async (trial) => ({ results: [{ evaluated: true }], ...scores[trial.caseId]! }) });
    vi.mocked(deps.store.findVersionInOrg).mockReturnValue({ ...version, passThreshold: 0.875, borderlineBand: 0.125 });
    const service = new EvalSuiteService(deps.store, deps.grader, deps.reviews);

    const result = await service.run(suite.id, 'org-a', {
      trials: Object.keys(scores).map((caseId) => ({ caseId, output: 'ok' })),
    });

    expect(deps.reviews.enqueue.mock.calls.map(([caseId]) => caseId)).toEqual(['edge-low', 'edge-high']);
    expect(result.kind === 'success' && result.value.borderlineCount).toBe(1);
  });
});
