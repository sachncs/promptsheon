import { describe, expect, it, vi } from 'vitest';
import type { EvalSuite, EvalSuiteRun, EvalSuiteRunStatus, EvalSuiteTrialResult, EvalSuiteVersion } from '@promptsheon/shared';
import {
  BackgroundEvalRuns,
  EVAL_RUN_STOPPED_ERROR,
  EvalRunCancelForbiddenError,
  EvalRunCapacityError,
  EvalRunResumeForbiddenError,
} from '../../src/application/background-eval-runs.js';
import {
  EvalSuiteService,
  type EvalSuiteRunStore,
  type EvalSuiteStore,
  type EvalTrial,
  type GraderFactory,
  type GraderResult,
  type RemainingTrials,
  type SuiteRunRemainder,
} from '../../src/application/eval-suite-service.js';

/*
 * The lifecycle of a background suite run: who may cancel it, how a cancel,
 * a lost heartbeat or a shutdown stops it between and inside trials, and what
 * each way of ending records. The grading arithmetic is covered by
 * eval-suite-service.test.ts.
 */

const ORG = 'org-a';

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

const store: EvalSuiteStore = {
  findByIdInOrg: (id, organizationId) => (id === suite.id && organizationId === ORG ? suite : null),
  findVersionInOrg: (id, currentVersion, organizationId) =>
    id === suite.id && currentVersion === version.version && organizationId === ORG ? version : null,
  findVersionByIdInOrg: (id, organizationId) => (id === version.id && organizationId === ORG ? version : null),
  listForRepositoryInOrg: () => [suite],
};

const PASS: GraderResult = { results: [{ evaluated: true }], weightedScore: 1, passed: true };

function graderOf(run: (trial: EvalTrial) => Promise<GraderResult> = async () => PASS) {
  const runner = { run: vi.fn(run) };
  const factory: GraderFactory = { create: vi.fn(() => runner) };
  return { factory, runner };
}

function runRecord(id: string, status: EvalSuiteRunStatus, startedBy: string | null = 'user-1'): EvalSuiteRun {
  return {
    id, suiteId: suite.id, suiteVersionId: version.id, n: 1, k: 1, passAtK: 0, passHatK: 0, rawScore: 0, passed: false,
    borderlineCount: 0, status, startedAt: suite.createdAt, finishedAt: null, error: null, subjectHash: null, datasetId: null,
    startedBy, completedTrials: 0, resumable: false,
  };
}

/** A run store whose every write succeeds and which knows no run until told. */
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

/** A promise the test resolves by hand, to hold a run inside a trial. */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

/** A trial source that holds the run inside it until released; `entered` resolves once the run reaches it. */
function heldTrial(caseId = 'held') {
  const entered = deferred();
  const hold = deferred();
  const source = async (): Promise<EvalTrial> => {
    entered.release();
    await hold.promise;
    return { caseId, output: 'ok' };
  };
  return { source, entered: entered.promise, release: hold.release };
}

function started(service: EvalSuiteService, trials: Parameters<EvalSuiteService['start']>[2]['trials'], startedBy?: string) {
  const start = service.start(suite.id, ORG, { trials, ...(startedBy === undefined ? {} : { startedBy }) });
  if (start.kind !== 'started') throw new Error(`run did not start: ${start.kind}`);
  return start;
}

const reviews = () => ({ enqueue: vi.fn() });

describe('recording a suite run', () => {
  it('records who started the run, or null for the platform, and the subject it is evidence about', async () => {
    const runStore = runStoreMock();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    const subject = { hash: 'manifest-hash', datasetId: 'dataset-1' };

    await service.run(suite.id, ORG, { trials: [{ caseId: 'a', output: 'ok' }], startedBy: 'user-1', subject });
    await service.run(suite.id, ORG, { trials: [{ caseId: 'a', output: 'ok' }] });

    const [first, second] = vi.mocked(runStore.createRun).mock.calls.map(([record]) => record);
    expect(first).toMatchObject({ startedBy: 'user-1', subject });
    expect(second?.startedBy).toBeNull();
    expect(second).not.toHaveProperty('subject');
  });

  it('records a trial without the optional fields it was not given, not even as undefined', async () => {
    const runStore = runStoreMock();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);

    await service.run(suite.id, ORG, { trials: [{ caseId: 'bare', output: 'ok' }] });

    expect(vi.mocked(runStore.addTrialResult).mock.calls[0]?.[0].trial).toStrictEqual({ caseId: 'bare', output: 'ok' });
  });

  it('grades the trial a source produces when the run reaches it, and records it under its case', async () => {
    const runStore = runStoreMock();
    const { factory, runner } = graderOf();
    const service = new EvalSuiteService(store, factory, reviews(), runStore);
    const produced: EvalTrial = { caseId: 'produced', output: 'executed' };

    const result = await service.run(suite.id, ORG, { trials: [async () => produced] });

    expect(result.kind).toBe('success');
    expect(runner.run).toHaveBeenCalledWith(produced);
    expect(runStore.addTrialResult).toHaveBeenCalledWith(expect.objectContaining({ seq: 0, caseId: 'produced' }));
  });

  it('fails a run with no trials: it measured nothing', async () => {
    const service = new EvalSuiteService(store, graderOf().factory, reviews());

    expect(await service.run(suite.id, ORG, { trials: [] })).toMatchObject({ kind: 'success', value: { passed: false } });
  });

  it('counts as borderline only the failing trials within the band', async () => {
    const scores: Record<string, GraderResult> = {
      'fails-in-band': { results: [{ evaluated: true }], weightedScore: 0.85, passed: false },
      'fails-at-edge': { results: [{ evaluated: true }], weightedScore: 0.8, passed: false },
      'passes-in-band': { results: [{ evaluated: true }], weightedScore: 0.95, passed: true },
    };
    const service = new EvalSuiteService(store, graderOf(async (trial) => scores[trial.caseId]!).factory, reviews());

    const result = await service.run(suite.id, ORG, { trials: Object.keys(scores).map((caseId) => ({ caseId, output: 'ok' })) });

    expect(result).toMatchObject({ kind: 'success', value: { borderlineCount: 2 } });
  });
});

describe('a suite run that fails', () => {
  it('records a grader that throws something other than an Error with a generic reason', async () => {
    const runStore = runStoreMock();
    const service = new EvalSuiteService(store, graderOf(async () => { throw 'boom'; }).factory, reviews(), runStore);

    expect(await service.run(suite.id, ORG, { trials: [{ caseId: 'a', output: 'ok' }] }))
      .toMatchObject({ kind: 'failed', error: 'grader failed' });
    expect(vi.mocked(runStore.failRun).mock.calls[0]?.[1]).toBe('grader failed');
  });

  it('reports the failure even with no run store to record it in', async () => {
    const service = new EvalSuiteService(store, graderOf(async () => { throw new Error('grader exploded'); }).factory, reviews());

    expect(await service.run(suite.id, ORG, { trials: [{ caseId: 'a', output: 'ok' }] }))
      .toMatchObject({ kind: 'failed', error: 'grader exploded' });
  });
});

describe('admitting suite runs', () => {
  it('runs two suite runs of one organization at once, each under its own key', async () => {
    const service = new EvalSuiteService(store, graderOf().factory, reviews());
    const hold = deferred();

    const first = started(service, [async () => { await hold.promise; return { caseId: 'a', output: 'ok' }; }]);
    const second = started(service, [{ caseId: 'b', output: 'ok' }]);
    hold.release();

    expect((await first.done).kind).toBe('success');
    expect((await second.done).kind).toBe('success');
  });

  it('refuses a run over the organization cap before recording it', async () => {
    const runStore = runStoreMock();
    const background = new BackgroundEvalRuns({ heartbeatMs: 60_000, maxPerOrganization: 1 });
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore, undefined, background);
    const hold = deferred();

    const first = started(service, [async () => { await hold.promise; return { caseId: 'a', output: 'ok' }; }]);
    expect(() => service.start(suite.id, ORG, { trials: [{ caseId: 'b', output: 'ok' }] })).toThrow(EvalRunCapacityError);
    expect(runStore.createRun).toHaveBeenCalledTimes(1);

    hold.release();
    await first.done;
  });
});

describe('cancelling a suite run', () => {
  it('finds no run without a run store, or for a run the organization does not have', () => {
    const canceller = { userId: 'user-1', admin: true };
    expect(new EvalSuiteService(store, graderOf().factory, reviews()).cancel(ORG, 'run-x', canceller)).toBeNull();

    const runStore = runStoreMock();
    expect(new EvalSuiteService(store, graderOf().factory, reviews(), runStore).cancel(ORG, 'run-x', canceller)).toBeNull();
    expect(runStore.findRunInOrg).toHaveBeenCalledWith('run-x', ORG);
    expect(runStore.cancelRun).not.toHaveBeenCalled();
  });

  it('returns a run that already ended as it is', () => {
    const runStore = runStoreMock();
    const ended = runRecord('run-x', 'completed');
    vi.mocked(runStore.findRunInOrg).mockReturnValue(ended);
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);

    expect(service.cancel(ORG, 'run-x', { userId: 'user-1', admin: true })).toBe(ended);
    expect(runStore.cancelRun).not.toHaveBeenCalled();
  });

  it('refuses a member who neither started the run nor is an admin', () => {
    const runStore = runStoreMock();
    vi.mocked(runStore.findRunInOrg).mockReturnValue(runRecord('run-x', 'running', 'user-1'));
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);

    expect(() => service.cancel(ORG, 'run-x', { userId: 'user-2', admin: false })).toThrow(EvalRunCancelForbiddenError);
    expect(runStore.cancelRun).not.toHaveBeenCalled();
  });

  it('stops a run waiting on its trial: the trial is neither graded nor recorded, and the run ends as recorded', async () => {
    const runStore = runStoreMock();
    const { factory, runner } = graderOf();
    const service = new EvalSuiteService(store, factory, reviews(), runStore);
    const held = heldTrial();
    const later = vi.fn(async () => ({ caseId: 'later', output: 'ok' }));

    const run = started(service, [held.source, later], 'user-1');
    await held.entered;
    vi.mocked(runStore.findRunInOrg)
      .mockReturnValueOnce(runRecord(run.runId, 'running'))
      .mockReturnValue(runRecord(run.runId, 'cancelled'));

    expect(service.cancel(ORG, run.runId, { userId: 'user-1', admin: false })).toMatchObject({ id: run.runId, status: 'cancelled' });
    expect(runStore.cancelRun).toHaveBeenCalledWith(run.runId, 'cancelled by user-1');
    held.release();

    expect(await run.done).toEqual({ kind: 'stopped', runId: run.runId, status: 'cancelled' });
    expect(runner.run).not.toHaveBeenCalled();
    expect(later).not.toHaveBeenCalled();
    expect(runStore.addTrialResult).not.toHaveBeenCalled();
    expect(runStore.failRun).not.toHaveBeenCalled();
    expect(runStore.interruptRun).not.toHaveBeenCalled();
  });

  it('does not record a trial whose grading the cancel interrupted', async () => {
    const runStore = runStoreMock();
    const entered = deferred();
    const hold = deferred();
    const grading = async () => { entered.release(); await hold.promise; return PASS; };
    const service = new EvalSuiteService(store, graderOf(grading).factory, reviews(), runStore);
    vi.mocked(runStore.findRunInOrg).mockImplementation((id) => runRecord(id, 'running'));

    const run = started(service, [{ caseId: 'first', output: 'ok' }]);
    await entered.promise;
    service.cancel(ORG, run.runId, { userId: 'admin-1', admin: true });
    hold.release();

    expect(await run.done).toMatchObject({ kind: 'stopped' });
    expect(runStore.addTrialResult).not.toHaveBeenCalled();
  });

  it('stops between trials, before producing the next one', async () => {
    const runStore = runStoreMock();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    const next = vi.fn(async () => ({ caseId: 'next', output: 'ok' }));
    let runId = '';
    vi.mocked(runStore.findRunInOrg).mockImplementation((id) => runRecord(id, 'running'));
    // The cancel lands right after the first trial is recorded.
    vi.mocked(runStore.addTrialResult).mockImplementation(() => {
      service.cancel(ORG, runId, { userId: 'admin-1', admin: true });
      return true;
    });

    const run = started(service, [{ caseId: 'first', output: 'ok' }, next]);
    runId = run.runId;

    expect(await run.done).toMatchObject({ kind: 'stopped' });
    expect(next).not.toHaveBeenCalled();
  });

  it('reports a run cancelled with no recorded status as cancelled', async () => {
    const held = heldTrial();
    const runStore = runStoreMock();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    const run = started(service, [held.source]);
    vi.mocked(runStore.findRunInOrg).mockReturnValueOnce(runRecord(run.runId, 'running'));

    await held.entered;
    service.cancel(ORG, run.runId, { userId: 'admin-1', admin: true });
    held.release();

    expect(await run.done).toEqual({ kind: 'stopped', runId: run.runId, status: 'cancelled' });
  });

  it('lets a cancel that lands after the last trial stand: the run does not finish or queue reviews', async () => {
    const runStore = runStoreMock();
    vi.mocked(runStore.finishRun).mockReturnValue(false);
    const queue = reviews();
    const borderline: GraderResult = { results: [{ evaluated: true }], weightedScore: 0.85, passed: false };
    const service = new EvalSuiteService(store, graderOf(async () => borderline).factory, queue, runStore);
    vi.mocked(runStore.findRunInOrg).mockImplementation((id) => runRecord(id, 'cancelled'));

    const result = await service.run(suite.id, ORG, { trials: [{ caseId: 'a', output: 'ok' }] });

    expect(result).toMatchObject({ kind: 'stopped', status: 'cancelled' });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });
});

describe('a suite run its server stops', () => {
  it('ends interrupted on shutdown, recording why', async () => {
    const runStore = runStoreMock();
    const background = new BackgroundEvalRuns({ heartbeatMs: 60_000, maxPerOrganization: 8 });
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore, undefined, background);
    const held = heldTrial();

    const run = started(service, [held.source]);
    await held.entered;
    const stopping = background.stop();
    held.release();
    await stopping;

    expect(await run.done).toEqual({ kind: 'stopped', runId: run.runId, status: 'interrupted' });
    expect(vi.mocked(runStore.interruptRun).mock.calls[0]?.slice(0, 2)).toEqual([run.runId, EVAL_RUN_STOPPED_ERROR]);
    expect(runStore.cancelRun).not.toHaveBeenCalled();
  });

  it('ends interrupted on shutdown with no run store to record it in', async () => {
    const background = new BackgroundEvalRuns({ heartbeatMs: 60_000, maxPerOrganization: 8 });
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), undefined, undefined, background);
    const held = heldTrial();

    const run = started(service, [held.source]);
    await held.entered;
    const stopping = background.stop();
    held.release();
    await stopping;

    expect(await run.done).toEqual({ kind: 'stopped', runId: run.runId, status: 'interrupted' });
  });

  it('keeps working while its heartbeat and cancel checks hold, with or without a run store', async () => {
    for (const runStore of [runStoreMock(), undefined]) {
      const background = new BackgroundEvalRuns({ heartbeatMs: 1, cancelCheckMs: 1, maxPerOrganization: 8 });
      const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore, undefined, background);
      const run = started(service, [async () => {
        // Several heartbeats pass while the trial is produced.
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { caseId: 'a', output: 'ok' };
      }]);

      expect((await run.done).kind).toBe('success');
      if (runStore) expect(vi.mocked(runStore.heartbeatRun).mock.calls[0]?.[0]).toBe(run.runId);
    }
  });

  it('stops once its heartbeat finds the run ended elsewhere', async () => {
    const runStore = runStoreMock();
    vi.mocked(runStore.heartbeatRun).mockReturnValue(false);
    vi.mocked(runStore.findRunInOrg).mockImplementation((id) => runRecord(id, 'cancelled'));
    const background = new BackgroundEvalRuns({ heartbeatMs: 1, maxPerOrganization: 8 });
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore, undefined, background);

    const run = started(service, [async () => {
      await vi.waitFor(() => expect(runStore.heartbeatRun).toHaveBeenCalled());
      return { caseId: 'a', output: 'ok' };
    }]);

    expect(await run.done).toEqual({ kind: 'stopped', runId: run.runId, status: 'cancelled' });
    expect(runStore.addTrialResult).not.toHaveBeenCalled();
  });
});

describe('planning a run', () => {
  it('refuses a plan that does not name one case per trial, recording nothing', () => {
    const runStore = runStoreMock();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    expect(() => service.start(suite.id, ORG, { trials: [{ caseId: 'a', output: 'ok' }], plannedCaseIds: ['a', 'b'] }))
      .toThrow('a run plans one case per trial: 2 cases for 1 trials');
    expect(runStore.createRun).not.toHaveBeenCalled();
  });

  it('records the planned cases with the run, and leaves them out when there are none', async () => {
    const runStore = runStoreMock();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    await started(service, [{ caseId: 'a', output: 'ok' }]).done;
    const planned = service.start(suite.id, ORG, { trials: [{ caseId: 'a', output: 'ok' }], plannedCaseIds: ['a'] });
    if (planned.kind === 'started') await planned.done;

    const [unplanned, withPlan] = vi.mocked(runStore.createRun).mock.calls.map(([record]) => record);
    expect(unplanned).not.toHaveProperty('plannedCaseIds');
    expect(withPlan?.plannedCaseIds).toEqual(['a']);
  });
});

describe('resuming a suite run', () => {
  const RUN = 'run-resumed';
  const PLAN = ['case-0', 'case-1', 'case-2'];

  /** A graded trial as the store keeps it. */
  function storedTrial(seq: number, caseId = PLAN[seq]!, overrides: Partial<EvalSuiteTrialResult> = {}): EvalSuiteTrialResult {
    return {
      id: `result-${seq}`, runId: RUN, seq, caseId, passed: true, weightedScore: 1,
      trial: { caseId, output: 'graded before' }, graderResult: { results: [{ evaluated: true }], weightedScore: 1, passed: true, vetoedBy: [] }, ...overrides,
    };
  }

  /** An interrupted run with a recorded plan and subject, and the store around it. */
  function interrupted(graded: EvalSuiteTrialResult[] = [storedTrial(0)], record: Partial<EvalSuiteRun> = {}) {
    const runStore = runStoreMock();
    const run: EvalSuiteRun = { ...runRecord(RUN, 'interrupted'), n: 3, k: 2, subjectHash: 'manifest-hash', datasetId: 'dataset-1', resumable: true, completedTrials: graded.length, ...record };
    vi.mocked(runStore.findRunInOrg).mockImplementation((id, organizationId) => (id === RUN && organizationId === ORG ? run : null));
    vi.mocked(runStore.plannedCaseIds).mockImplementation((id) => (id === RUN ? [...PLAN] : null));
    vi.mocked(runStore.listTrialResults).mockImplementation((id) => (id === RUN ? graded : []));
    vi.mocked(runStore.resumeRun).mockImplementation((id) => (id === RUN ? 2 : null));
    return { runStore, run };
  }

  /** Produces the remaining trials from the cases asked for, recording what was asked. */
  function producer() {
    const asked: SuiteRunRemainder[] = [];
    const produce = vi.fn(async (remainder: SuiteRunRemainder): Promise<RemainingTrials> => {
      asked.push(remainder);
      return { kind: 'trials', trials: remainder.caseIds.map((caseId) => ({ caseId, output: 'graded now' })) };
    });
    return { asked, produce };
  }

  const STARTER = { userId: 'user-1', admin: false };

  it('grades only the cases left, as the next attempt, and scores every trial of the run', async () => {
    const { runStore } = interrupted();
    const { factory, runner } = graderOf();
    const service = new EvalSuiteService(store, factory, reviews(), runStore);
    const { asked, produce } = producer();

    const resumed = await service.resume(ORG, suite.id, RUN, STARTER, produce);
    if (resumed.kind !== 'started') throw new Error(`not resumed: ${resumed.kind}`);
    const end = await resumed.done;

    expect(asked).toEqual([{ subject: { hash: 'manifest-hash', datasetId: 'dataset-1' }, caseIds: ['case-1', 'case-2'] }]);
    expect(runner.run.mock.calls.map(([trial]) => trial.caseId)).toEqual(['case-1', 'case-2']);
    // Recorded after the trial the first attempt graded, under the attempt the resume took.
    expect(vi.mocked(runStore.addTrialResult).mock.calls.map(([trial]) => [trial.seq, trial.caseId, trial.attempt])).toEqual([[1, 'case-1', 2], [2, 'case-2', 2]]);
    expect(vi.mocked(runStore.finishRun).mock.calls[0]?.[0]).toMatchObject({ id: RUN, attempt: 2 });
    if (end.kind !== 'success') throw new Error(`resumed run ended ${end.kind}`);
    // n and k are the run's own, and the trial graded before counts toward its score.
    expect(end.value.results.map(({ trial }) => trial.caseId)).toEqual(PLAN);
    // Read back exactly as stored: no optional field it lacked, not even as undefined.
    expect(end.value.results[0]).toStrictEqual({ trial: { caseId: 'case-0', output: 'graded before' }, result: { results: [{ evaluated: true }], weightedScore: 1, passed: true, vetoedBy: [] } });
    expect(end.value.passAtK).toBe(1);
    expect(end.value).toMatchObject({ runId: RUN, rawScore: 1, passed: true });
  });

  it('beats and reads its cancel as the attempt the resume took', async () => {
    const { runStore } = interrupted();
    const background = new BackgroundEvalRuns({ heartbeatMs: 1, cancelCheckMs: 1, maxPerOrganization: 8 });
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore, undefined, background);
    const held = heldTrial('case-1');
    const resumed = await service.resume(ORG, suite.id, RUN, STARTER, async () => ({ kind: 'trials', trials: [held.source, { caseId: 'case-2', output: 'ok' }] }));
    if (resumed.kind !== 'started') throw new Error(`not resumed: ${resumed.kind}`);
    await held.entered;
    await vi.waitFor(() => {
      expect(runStore.heartbeatRun).toHaveBeenCalledWith(RUN, 2);
      expect(runStore.isRunRunning).toHaveBeenCalledWith(RUN, 2);
    });
    held.release();
    expect((await resumed.done).kind).toBe('success');
    await background.stop();
  });

  it('stops a resumed attempt that another server cancelled, recording nothing more', async () => {
    const { runStore } = interrupted();
    vi.mocked(runStore.isRunRunning).mockReturnValue(false);
    vi.mocked(runStore.findRunInOrg).mockImplementation((id) => (id === RUN ? { ...runRecord(RUN, 'cancelled') } : null));
    vi.mocked(runStore.findRunInOrg).mockImplementationOnce((id) => (id === RUN ? { ...runRecord(RUN, 'interrupted'), subjectHash: 'h', datasetId: 'd' } : null));
    const background = new BackgroundEvalRuns({ heartbeatMs: 60_000, cancelCheckMs: 1, maxPerOrganization: 8 });
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore, undefined, background);
    const held = heldTrial('case-1');
    const resumed = await service.resume(ORG, suite.id, RUN, STARTER, async () => ({ kind: 'trials', trials: [held.source] }));
    if (resumed.kind !== 'started') throw new Error(`not resumed: ${resumed.kind}`);

    await held.entered;
    // The check finds the run no longer runs as this attempt; the trial then ends and is not recorded.
    await vi.waitFor(() => expect(runStore.isRunRunning).toHaveBeenCalledWith(RUN, 2));
    held.release();
    expect(await resumed.done).toEqual({ kind: 'stopped', runId: RUN, status: 'cancelled' });
    expect(runStore.addTrialResult).not.toHaveBeenCalled();
    expect(runStore.finishRun).not.toHaveBeenCalled();
    await background.stop();
  });

  it('is for the member who started the run or an admin', async () => {
    const { runStore } = interrupted();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    const { produce } = producer();

    await expect(service.resume(ORG, suite.id, RUN, { userId: 'user-2', admin: false }, produce)).rejects.toBeInstanceOf(EvalRunResumeForbiddenError);
    expect(produce).not.toHaveBeenCalled();
    expect(runStore.resumeRun).not.toHaveBeenCalled();
    const resumed = await service.resume(ORG, suite.id, RUN, { userId: 'user-2', admin: true }, produce);
    expect(resumed.kind).toBe('started');
    if (resumed.kind === 'started') await resumed.done;
  });

  it('finds no run without a run store, in another organization, or under another suite', async () => {
    const { runStore } = interrupted();
    const { produce } = producer();
    expect(await new EvalSuiteService(store, graderOf().factory, reviews()).resume(ORG, suite.id, RUN, STARTER, produce)).toEqual({ kind: 'run-not-found' });
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    expect(await service.resume('org-b', suite.id, RUN, STARTER, produce)).toEqual({ kind: 'run-not-found' });
    expect(await service.resume(ORG, 'suite-2', RUN, STARTER, produce)).toEqual({ kind: 'run-not-found' });
    expect(produce).not.toHaveBeenCalled();
  });

  it('returns a run that is not interrupted as it is', async () => {
    const { runStore, run } = interrupted([], { status: 'running' });
    const { produce } = producer();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    expect(await service.resume(ORG, suite.id, RUN, STARTER, produce)).toEqual({ kind: 'not-interrupted', run });
    expect(produce).not.toHaveBeenCalled();
  });

  it.each([
    ['no planned cases', { plan: null }],
    ['no subject', { record: { subjectHash: null } }],
    ['no dataset', { record: { datasetId: null } }],
  ])('refuses a run with %s: its trials were supplied by its caller', async (_name, setup: { plan?: null; record?: Partial<EvalSuiteRun> }) => {
    const { runStore } = interrupted([], setup.record);
    if (setup.plan === null) vi.mocked(runStore.plannedCaseIds).mockReturnValue(null);
    const { produce } = producer();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    const refused = await service.resume(ORG, suite.id, RUN, STARTER, produce);
    expect(refused).toMatchObject({ kind: 'not-resumable', reason: expect.stringMatching(/supplied by its caller/) });
    expect(produce).not.toHaveBeenCalled();
    expect(runStore.resumeRun).not.toHaveBeenCalled();
  });

  it.each([
    ['more trials than planned cases', [storedTrial(0), storedTrial(1), storedTrial(2), storedTrial(3, 'case-3')]],
    ['a trial out of order', [storedTrial(1)]],
    ['a trial of the right case at the wrong place', [storedTrial(1, 'case-0')]],
    ['a trial of a case the run did not plan', [storedTrial(0, 'case-9')]],
  ])('refuses a run whose graded trials do not follow its plan: %s', async (_name, graded) => {
    const { runStore } = interrupted(graded);
    const { produce } = producer();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    expect(await service.resume(ORG, suite.id, RUN, STARTER, produce)).toEqual({ kind: 'not-resumable', reason: 'the trials the run graded do not follow its planned cases' });
    expect(produce).not.toHaveBeenCalled();
  });

  it('resumes a run that graded every planned case, grading nothing more', async () => {
    const { runStore } = interrupted([storedTrial(0), storedTrial(1), storedTrial(2)]);
    const { factory, runner } = graderOf();
    const { asked, produce } = producer();
    const service = new EvalSuiteService(store, factory, reviews(), runStore);
    const resumed = await service.resume(ORG, suite.id, RUN, STARTER, produce);
    if (resumed.kind !== 'started') throw new Error(`not resumed: ${resumed.kind}`);
    expect((await resumed.done).kind).toBe('success');
    expect(asked[0]?.caseIds).toEqual([]);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('refuses a run whose suite or version is gone', async () => {
    const { produce } = producer();
    for (const record of [{ suiteVersionId: 'version-gone' }]) {
      const { runStore } = interrupted([], record);
      const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
      expect(await service.resume(ORG, suite.id, RUN, STARTER, produce)).toEqual({ kind: 'not-resumable', reason: 'the suite version the run graded with no longer exists' });
    }
    const { runStore } = interrupted();
    const noSuite: EvalSuiteStore = { ...store, findByIdInOrg: () => null };
    const service = new EvalSuiteService(noSuite, graderOf().factory, reviews(), runStore);
    expect(await service.resume(ORG, suite.id, RUN, STARTER, produce)).toEqual({ kind: 'not-resumable', reason: 'the suite version the run graded with no longer exists' });
    expect(produce).not.toHaveBeenCalled();
  });

  it.each([
    ['without its vetoes', { results: [], weightedScore: 1, passed: true }],
    ['with a grader whose evaluated flag is not a boolean', { results: [{ evaluated: 'yes' }], weightedScore: 1, passed: true, vetoedBy: [] }],
  ])('refuses a run whose graded trials were recorded %s', async (_name, graderResult) => {
    const { runStore } = interrupted([storedTrial(0, 'case-0', { graderResult })]);
    const { produce } = producer();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    expect(await service.resume(ORG, suite.id, RUN, STARTER, produce)).toMatchObject({ kind: 'not-resumable', reason: expect.stringMatching(/recorded without everything/) });
    expect(produce).not.toHaveBeenCalled();
  });

  it('records a trial with no vetoes as vetoing nothing, so the run can be resumed from it', async () => {
    const runStore = runStoreMock();
    const { factory } = graderOf(async () => ({ results: [{ evaluated: true }], weightedScore: 1, passed: true }));
    await started(new EvalSuiteService(store, factory, reviews(), runStore), [{ caseId: 'a', output: 'ok' }]).done;
    expect(vi.mocked(runStore.addTrialResult).mock.calls[0]?.[0].graderResult).toStrictEqual({ results: [{ evaluated: true }], weightedScore: 1, passed: true, vetoedBy: [] });
  });

  it('stops an attempt whose trial the store refused, since a later attempt owns the run now, grading and ending nothing more', async () => {
    const runStore = runStoreMock();
    vi.mocked(runStore.addTrialResult).mockReturnValue(false);
    vi.mocked(runStore.findRunInOrg).mockImplementation((id) => runRecord(id, 'running'));
    const { factory, runner } = graderOf();
    const run = started(new EvalSuiteService(store, factory, reviews(), runStore), [{ caseId: 'a', output: 'ok' }, { caseId: 'b', output: 'ok' }]);

    expect(await run.done).toEqual({ kind: 'stopped', runId: run.runId, status: 'running' });
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(runStore.finishRun).not.toHaveBeenCalled();
  });

  it('reads back every optional field of a graded trial, and leaves out the ones it lacked', async () => {
    const full = {
      caseId: 'case-0', output: 'o', transcript: 't', finalState: { done: true }, referenceTranscript: 'r',
      toolCalls: [{ tool: 'search', args: { q: 1 }, result: 'hit' }, { tool: 'noop', args: {} }],
    };
    const { runStore } = interrupted([storedTrial(0, 'case-0', {
      trial: full, graderResult: { results: [{ evaluated: false, name: 'g' }, { name: 'h' }], weightedScore: 0.5, passed: false, vetoedBy: ['hard'] },
    })]);
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    const resumed = await service.resume(ORG, suite.id, RUN, STARTER, async () => ({ kind: 'trials', trials: [] }));
    if (resumed.kind !== 'started') throw new Error(`not resumed: ${resumed.kind}`);
    const end = await resumed.done;
    if (end.kind !== 'success') throw new Error(`resumed run ended ${end.kind}`);
    expect(end.value.results[0]).toStrictEqual({
      trial: full,
      result: { results: [{ evaluated: false, name: 'g' }, { name: 'h' }], weightedScore: 0.5, passed: false, vetoedBy: ['hard'] },
    });
    expect(end.value.passed).toBe(false);
  });

  it('reports why the remaining trials could not be produced, and takes nothing back', async () => {
    const { runStore } = interrupted();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    expect(await service.resume(ORG, suite.id, RUN, STARTER, async () => ({ kind: 'unavailable', reason: 'the planned cases are gone' })))
      .toEqual({ kind: 'not-resumable', reason: 'the planned cases are gone' });
    expect(runStore.resumeRun).not.toHaveBeenCalled();
  });

  it('reports the run as it stands when another request resumed or ended it first', async () => {
    const { runStore, run } = interrupted();
    vi.mocked(runStore.resumeRun).mockReturnValue(null);
    const { produce } = producer();
    const service = new EvalSuiteService(store, graderOf().factory, reviews(), runStore);
    const running = { ...run, status: 'running' as const };
    vi.mocked(runStore.findRunInOrg).mockReturnValueOnce(run).mockReturnValueOnce(running);
    expect(await service.resume(ORG, suite.id, RUN, STARTER, produce)).toEqual({ kind: 'not-interrupted', run: running });

    vi.mocked(runStore.findRunInOrg).mockReturnValueOnce(run).mockReturnValueOnce(null);
    expect(await service.resume(ORG, suite.id, RUN, STARTER, produce)).toEqual({ kind: 'run-not-found' });
  });
});
