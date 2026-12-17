import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory, type Manifest, type OrgRole } from '@promptsheon/shared';
import { GraderRunner } from '../src/agents/evaluation/grader-runner.js';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/executor.js';
import {
  BackgroundEvalRuns,
  EVAL_RUN_STALE_AFTER_MS,
  EVAL_RUN_STOPPED_ERROR,
  EvalRunCapacityError,
  EvalRunsStoppingError,
  reconcileInterruptedEvalRuns,
} from '../src/application/background-eval-runs.js';
import { EvalSuiteService, type EvalTrial, type GraderFactory } from '../src/application/eval-suite-service.js';
import { assessEvaluationHistory } from '../src/application/release-evaluation.js';
import { ReleaseEvaluationRunner } from '../src/application/release-evaluation-runner.js';
import { SuiteSubjectRunner } from '../src/application/suite-subject-runner.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalRepo } from '../src/repos/eval.js';
import { EvalRunCapacityRepo } from '../src/repos/eval-run-capacity.js';
import { EvalSuiteRepo, HumanReviewRepo } from '../src/repos/eval-suite.js';
import { MutationProposalRepo } from '../src/repos/mutation-proposal.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { registerEvalRoutes } from '../src/routes/eval.js';
import { registerEvalSuiteRoutes } from '../src/routes/eval-suite.js';
import { seedCapability } from './application/release-fixtures.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';
import { HangingModel } from './helpers/hanging-model.js';
import { PRECONDITION_FAILED_BODY, refusingPreconditions } from './helpers/preconditions.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerReleaseRoutes } from '../src/routes/release.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { MembershipRepo } from '../src/repos/org.js';
import { AuditChain } from '../src/audit/chain.js';
import { ReleaseOverlayRepo } from '../src/repos/release-overlay.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { ReleaseService } from '../src/application/release-service.js';
import type { PreconditionCheck } from '../src/application/precondition-gate.js';
import { strandsJudgeTransport } from '../src/evaluation/judge.js';
import { meteredModelFactory } from '../src/agents/spend-gated-model.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));
const ORG = 'org-1';
const ASYNC = { prefer: 'respond-async' };

/** A promise and the function that settles it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** Resolves once `condition` holds, checking every few milliseconds. */
async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((settle) => setTimeout(settle, 5));
  }
}

/**
 * A grader whose every trial waits for the test to release it, so a run can
 * be observed and cancelled while it is grading. Each trial passes.
 */
class GatedGrader implements GraderFactory {
  readonly graded: string[] = [];
  private gates: Array<() => void> = [];

  create(): { run(input: EvalTrial): Promise<{ results: Array<{ evaluated: boolean }>; weightedScore: number; passed: boolean }> } {
    return {
      run: async (trial) => {
        const gate = deferred();
        this.gates.push(gate.resolve);
        await gate.promise;
        this.graded.push(trial.caseId);
        return { results: [{ evaluated: true }], weightedScore: 1, passed: true };
      },
    };
  }

  /** Trials waiting to be graded. */
  get waiting(): number {
    return this.gates.length;
  }

  /** Lets every waiting trial finish grading. */
  releaseAll(): void {
    const gates = this.gates;
    this.gates = [];
    for (const open of gates) open();
  }
}

/**
 * Stands in for the manifest executor at its boundary: each execution waits
 * until its signal aborts (a cancel or a shutdown), or until released.
 */
class StallingExecutor {
  readonly started: string[] = [];
  readonly aborted: string[] = [];
  private release = deferred();

  async execute(manifestHash: string, _manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace> {
    this.started.push(manifestHash);
    const signal = options.signal;
    await Promise.race([
      this.release.promise,
      new Promise<void>((settle) => signal?.addEventListener('abort', () => settle(), { once: true })),
    ]);
    if (signal?.aborted) {
      this.aborted.push(manifestHash);
      throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
    }
    return { status: 'completed', totalCost: 0, nodeResults: { leaf: { output: 'complaint', toolCalls: [] } } } as unknown as ExecutionTrace;
  }

  /** Lets every execution, now and later, complete. */
  finish(): void {
    this.release.resolve();
  }
}

/**
 * Stands in for the manifest executor at its boundary: records the review of
 * each case it executes, and holds the executions of `stalled` reviews until
 * their signal aborts (a shutdown). Every other execution completes.
 */
class ScriptedExecutor {
  readonly executed: string[] = [];

  constructor(private readonly stalled: ReadonlySet<string> = new Set()) {}

  async execute(_manifestHash: string, _manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace> {
    const review = String(options.inputs['review']);
    this.executed.push(review);
    if (this.stalled.has(review)) {
      await new Promise<void>((settle) => options.signal?.addEventListener('abort', () => settle(), { once: true }));
      throw new Error('aborted');
    }
    return { status: 'completed', totalCost: 0, nodeResults: { leaf: { output: 'complaint', toolCalls: [] } } } as unknown as ExecutionTrace;
  }
}

describe('evaluation runs in the background', () => {
  let db: Database.Database;
  let suites: EvalSuiteRepo;
  let evals: EvalRepo;
  let datasets: DatasetRepo;
  let suiteId: string;
  let datasetId: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    suites = new EvalSuiteRepo(db);
    evals = new EvalRepo(db);
    datasets = new DatasetRepo(db);
    datasetId = seedCapability(db, ORG, 'cap-1').datasetId;
    for (let i = 0; i < 3; i++) datasets.addCaseInOrg(datasetId, ORG, { inputs: JSON.stringify({ review: `r${i}` }), expected: '"complaint"' });
    suiteId = suites.createInOrg({
      capabilityId: 'cap-1', repositoryId: null, name: 'Tags', description: null, passThreshold: 0.9, borderlineBand: 0.05, createdBy: 'api',
      initialGraders: [{ name: 'tag', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: '^complaint$', field: 'output' } }],
      notes: null,
    }, ORG)!.suite.id;
  });

  afterEach(() => db.close());

  /** An app whose requests act as the member named by the x-user and x-role headers. */
  async function appWith(deps: { service: EvalSuiteService; subjectRunner?: SuiteSubjectRunner; background: BackgroundEvalRuns }): Promise<FastifyInstance> {
    const app = Fastify();
    registerErrorHandler(app);
    app.addHook('preHandler', (request, _reply, done) => {
      const role = (request.headers['x-role'] as OrgRole | undefined) ?? 'editor';
      request.orgContext = testOrgContext(ORG, role, (request.headers['x-user'] as string | undefined) ?? 'u-starter');
      done();
    });
    const humanReviewRepo = new HumanReviewRepo(db);
    registerEvalSuiteRoutes(app, {
      suiteRepo: suites,
      humanReviewRepo,
      datasets,
      suiteExecution: deps.service,
      ...(deps.subjectRunner ? { subjectRunner: deps.subjectRunner } : {}),
    });
    registerEvalRoutes(app, evals, new EvaluationAgent(buildTestConfig()), { allowedHosts: [], allowPrivateNetworks: true }, datasets, undefined, deps.background);
    await app.ready();
    return app;
  }

  const trials = [{ caseId: 'c1', output: 'complaint' }, { caseId: 'c2', output: 'complaint' }];

  describe('suite runs', () => {
    let app: FastifyInstance;
    let background: BackgroundEvalRuns;
    let grader: GatedGrader;

    beforeEach(async () => {
      background = new BackgroundEvalRuns();
      grader = new GatedGrader();
      app = await appWith({ service: new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, background), background });
    });

    afterEach(async () => {
      grader.releaseAll();
      await background.stop();
      await app.close();
    });

    const start = (headers: Record<string, string> = {}) =>
      app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/run`, headers: { ...ASYNC, ...headers }, payload: { trials } });
    const read = async (runId: string) =>
      (await app.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}/runs/${runId}` })).json().run as { status: string; completedTrials: number; startedBy: string | null; error: string | null };

    it('answers 202 at once and grades in the background, saving each trial as it is graded', async () => {
      const response = await start();
      expect(response.statusCode).toBe(202);
      const runId = response.json().run.id as string;
      expect(response.headers['location']).toBe(`/api/eval-suites/${suiteId}/runs/${runId}`);
      expect(response.json().run).toMatchObject({ status: 'running', n: 2, completedTrials: 0, startedBy: 'u-starter' });

      await until(() => grader.waiting === 1);
      grader.releaseAll();
      await until(() => grader.graded.length === 1 && grader.waiting === 1);
      expect(await read(runId)).toMatchObject({ status: 'running', completedTrials: 1 });

      grader.releaseAll();
      await background.idle();
      expect(await read(runId)).toMatchObject({ status: 'completed', completedTrials: 2 });
    });

    it('still answers with the graded run when the caller waits for it', async () => {
      const waiting = app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/run`, payload: { trials } });
      await until(() => grader.waiting === 1);
      grader.releaseAll();
      await until(() => grader.waiting === 1);
      grader.releaseAll();
      const response = await waiting;
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ passed: true, rawScore: 1 });
    });

    it('lets the member who started a run cancel it, which grades nothing more', async () => {
      const runId = (await start()).json().run.id as string;
      await until(() => grader.waiting === 1);

      const cancelled = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/cancel` });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json().run).toMatchObject({ status: 'cancelled', error: 'cancelled by u-starter' });

      // The trial already being graded finishes, but neither it nor any later one is recorded.
      grader.releaseAll();
      await background.idle();
      expect(grader.graded).toEqual(['c1']);
      expect(await read(runId)).toMatchObject({ status: 'cancelled', completedTrials: 0 });
      // A run already ended is returned as it is.
      const again = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/cancel` });
      expect(again.json().run).toMatchObject({ status: 'cancelled' });
    });

    it('refuses a cancel from another member, but not from an admin', async () => {
      const runId = (await start()).json().run.id as string;
      const other = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/cancel`, headers: { 'x-user': 'u-other' } });
      expect(other.statusCode).toBe(403);
      expect(other.json()).toMatchObject({ error: { code: 'EVAL_RUN_CANCEL_FORBIDDEN' } });
      expect(await read(runId)).toMatchObject({ status: 'running' });

      const admin = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/cancel`, headers: { 'x-user': 'u-admin', 'x-role': 'admin' } });
      expect(admin.json().run).toMatchObject({ status: 'cancelled', error: 'cancelled by u-admin' });
    });

    it('ends a run as interrupted when its server stops, and refuses new runs while it does', async () => {
      const runId = (await start()).json().run.id as string;
      await until(() => grader.waiting === 1);
      const stopping = background.stop();
      grader.releaseAll();
      await stopping;
      expect(await read(runId)).toMatchObject({ status: 'interrupted', error: EVAL_RUN_STOPPED_ERROR });

      const refused = await start();
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ error: { code: 'SERVER_STOPPING' } });
    });

    it('stops a run that another server cancelled at its next heartbeat', async () => {
      const beating = new BackgroundEvalRuns({ heartbeatMs: 10, maxPerOrganization: 8 });
      const service = new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, beating);
      const started = service.start(suiteId, ORG, { trials, startedBy: 'u-starter' });
      if (started.kind !== 'started') throw new Error('run did not start');
      await until(() => grader.waiting === 1);

      // Another server records the cancel; this one only learns of it through the heartbeat.
      suites.cancelRun(started.runId, 'cancelled by u-admin');
      await new Promise((settle) => setTimeout(settle, 50));
      grader.releaseAll();
      expect(await started.done).toEqual({ kind: 'stopped', runId: started.runId, status: 'cancelled' });
      expect(grader.graded).toEqual(['c1']);
    });

    it('stops a run another server cancelled within one cancel check, aborting the judge call in flight, without waiting for the heartbeat', async () => {
      const CHECK_MS = 20;
      // The heartbeat would take a minute: only the cancel check can stop the run in time.
      const checking = new BackgroundEvalRuns({ heartbeatMs: 60_000, cancelCheckMs: CHECK_MS, maxPerOrganization: 8 });
      const judge = new HangingModel();
      // Graders whose judge runs on a model bound to the run's signal, as the server's rubric graders are.
      const judged: GraderFactory = {
        create: (_specs, _organizationId, signal) => ({
          run: async () => {
            const transport = strandsJudgeTransport(meteredModelFactory({
              config: buildTestConfig(), injected: () => judge, spend: undefined, scope: { orgId: ORG, capabilityId: 'judge' }, ...(signal ? { signal } : {}),
            }));
            await transport('grade it', '{}');
            return { results: [{ evaluated: true }], weightedScore: 1, passed: true };
          },
        }),
      };
      const service = new EvalSuiteService(suites, judged, new HumanReviewRepo(db), suites, undefined, checking);
      const started = service.start(suiteId, ORG, { trials, startedBy: 'u-starter' });
      if (started.kind !== 'started') throw new Error('run did not start');
      await until(() => judge.calls === 1);

      // Another server over the same database records the cancel; this one reads it at its next check.
      const cancelledAt = performance.now();
      new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, new BackgroundEvalRuns())
        .cancel(ORG, started.runId, { userId: 'u-admin', admin: true });
      expect(await started.done).toEqual({ kind: 'stopped', runId: started.runId, status: 'cancelled' });
      const stoppedAfterMs = performance.now() - cancelledAt;

      expect(judge.signals[0]?.aborted).toBe(true);
      expect(judge.calls).toBe(1);
      expect(stoppedAfterMs).toBeLessThan(CHECK_MS * 10);
      await checking.stop();
    });

    it('limits how many runs one organization may have working at once', async () => {
      const small = new BackgroundEvalRuns({ heartbeatMs: 1_000, maxPerOrganization: 1 });
      const service = new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, small);
      expect(service.start(suiteId, ORG, { trials }).kind).toBe('started');
      expect(() => service.start(suiteId, ORG, { trials })).toThrow(EvalRunCapacityError);
      // The refused run left no row behind.
      expect(suites.listRunsInOrg(suiteId, ORG)).toHaveLength(1);
      grader.releaseAll();
      await until(() => grader.waiting === 1);
      grader.releaseAll();
      await small.stop();
      expect(() => service.start(suiteId, ORG, { trials })).toThrow(EvalRunsStoppingError);
    });
  });

  describe('executed suite runs', () => {
    it('aborts the case being executed when the run is cancelled, and executes no other', async () => {
      const proposals = new MutationProposalRepo(db);
      const proposalId = proposals.create({
        organizationId: ORG, sourceHash: 'src-hash', candidateHash: 'cand-hash', mutationKind: 'prompt', changes: {},
        rationale: 'r', expectedOutcome: 'e', authorType: 'system', authorId: 'evolver', risk: 'low', confidence: 0.5,
      }).id;
      const executor = new StallingExecutor();
      const background = new BackgroundEvalRuns();
      const service = new EvalSuiteService(suites, { create: (specs) => new GraderRunner(specs) }, new HumanReviewRepo(db), suites, undefined, background);
      const subjectRunner = new SuiteSubjectRunner({
        findProposalInOrg: (id, org) => proposals.findInOrg(id, org),
        findSuiteInOrg: (id, org) => suites.findByIdInOrg(id, org),
        findDatasetInOrg: (id, org) => datasets.findByIdInOrg(id, org),
        findCasesInOrg: (id, org) => datasets.findCasesInOrg(id, org),
        resolveManifest: async () => buildLeafManifest({ metadata: { capabilityId: 'cap-1' } }),
      }, executor, service);
      const app = await appWith({ service, subjectRunner, background });

      const response = await app.inject({
        method: 'POST', url: `/api/eval-suites/${suiteId}/execute`, headers: ASYNC, payload: { proposalId, subject: 'candidate', datasetId },
      });
      expect(response.statusCode).toBe(202);
      const runId = response.json().run.id as string;
      expect(response.json().run).toMatchObject({ status: 'running', n: 3, subjectHash: 'cand-hash' });
      await until(() => executor.started.length === 1);

      await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/cancel` });
      await background.idle();
      expect(executor.aborted).toEqual(['cand-hash']);
      expect(executor.started).toHaveLength(1);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'cancelled', completedTrials: 0 });
      await app.close();
    });
  });

  describe('release evaluations', () => {
    let releaseId: string;
    let secondDatasetId: string;

    beforeEach(() => {
      const manifest = buildLeafManifest({ metadata: { capabilityId: 'cap-1' }, evaluation: { datasets: [], scorers: ['deterministic'], passThreshold: 0.5 } });
      releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(manifest), environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      secondDatasetId = datasets.createInOrg({ capabilityId: 'cap-1', name: 'More' }, ORG)!.id;
      datasets.addCaseInOrg(secondDatasetId, ORG, { inputs: '{}', expected: '"complaint"' });
    });

    /** A runner on its own server (its own background runs) over the shared database. */
    const runnerOn = (background: BackgroundEvalRuns, executor: StallingExecutor, preconditions?: PreconditionCheck) => new ReleaseEvaluationRunner({
      findReleaseInOrg: (id, org) => new ReleaseRepo(db).findByIdInOrg(id, org),
      findDatasetsForCapabilityInOrg: (capabilityId, org) => datasets.findByCapabilityIdInOrg(capabilityId, org),
      findCases: (id) => datasets.findCases(id),
      startReleaseRuns: (data, org) => evals.startReleaseRuns(data, org),
      updateRun: (id, data) => evals.updateRun(id, data),
      addResult: (data) => evals.addResult(data),
      endRuns: (ids, status, error) => evals.endRuns(ids, status, error),
      heartbeatRuns: (ids) => evals.heartbeatRuns(ids),
    }, () => new EvaluationAgent(buildTestConfig()), executor, background, undefined, preconditions);

    it('records no run and executes no case when a precondition of the release\'s capability does not pass, answering 409', async () => {
      const preconditions = refusingPreconditions();
      const executor = new StallingExecutor();
      const app = Fastify();
      registerErrorHandler(app);
      app.addHook('preHandler', (request, _reply, done) => {
        request.orgContext = testOrgContext(ORG, 'editor', 'u-starter');
        done();
      });
      const releases = new ReleaseRepo(db);
      registerReleaseRoutes(app, releases, {
        manifestRepo: new ManifestRepo(db),
        auditChain: new AuditChain(db),
        overlayRepo: new ReleaseOverlayRepo(db),
        signingKeyRepo: new SigningKeyRepo(db),
        releaseService: new ReleaseService(releases, new ManifestRepo(db), new AuditChain(db), { voterRole: (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId) }),
        releaseEvaluations: runnerOn(new BackgroundEvalRuns(), executor, preconditions),
      });
      await app.ready();

      const response = await app.inject({ method: 'POST', url: `/api/releases/${releaseId}/evaluate` });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual(PRECONDITION_FAILED_BODY);
      // The release names no version, so its capability's preconditions are the ones checked.
      expect(preconditions.requests).toEqual([{ organizationId: ORG, actorId: 'u-starter', capabilityId: 'cap-1' }]);
      expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG)).toEqual([]);
      expect(executor.started).toEqual([]);
      await app.close();
    });

    it('records a run per dataset before any case runs, so a second server cannot evaluate the release again', async () => {
      const executor = new StallingExecutor();
      const background = new BackgroundEvalRuns();
      const started = await runnerOn(background, executor).start(releaseId, ORG, 'u-starter');
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      expect(started.runs.map((run) => run.datasetId).sort()).toEqual([datasetId, secondDatasetId].sort());
      expect(started.runs.every((run) => run.status === 'running' && run.startedBy === 'u-starter')).toBe(true);
      // Every dataset is pending, not failing, while the evaluation runs.
      expect(assessEvaluationHistory(evals.findRunsByReleaseIdInOrg(releaseId, ORG)).verdict).toBe('pending');

      expect(await runnerOn(new BackgroundEvalRuns(), new StallingExecutor()).start(releaseId, ORG)).toEqual({ kind: 'already_running' });

      executor.finish();
      expect(await started.done).toMatchObject({ kind: 'completed' });
      expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG).map((run) => run.status)).not.toContain('running');
    });

    it('cancels the whole evaluation from any of its runs, and the cancel decides nothing about the release', async () => {
      const executor = new StallingExecutor();
      const background = new BackgroundEvalRuns();
      const started = await runnerOn(background, executor).start(releaseId, ORG, 'u-starter');
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      await until(() => executor.started.length === 1);
      const app = await appWith({ service: new EvalSuiteService(suites, new GatedGrader(), new HumanReviewRepo(db)), background });

      const response = await app.inject({ method: 'POST', url: `/api/eval-runs/${started.runs[1]!.id}/cancel` });
      expect(response.statusCode).toBe(200);
      expect(response.json().run).toMatchObject({ status: 'cancelled', error: 'cancelled by u-starter' });
      expect(await started.done).toMatchObject({ kind: 'stopped' });
      expect(executor.aborted).toHaveLength(1);
      expect(executor.started).toHaveLength(1);
      const runs = evals.findRunsByReleaseIdInOrg(releaseId, ORG);
      expect(runs.map((run) => run.status)).toEqual(['cancelled', 'cancelled']);
      expect(evals.findResultsByRunId(started.runs[0]!.id)).toEqual([]);
      expect(assessEvaluationHistory(runs).verdict).toBe('none');
      await app.close();
    });

    it('stops an evaluation another server cancelled within one cancel check, without waiting for the heartbeat', async () => {
      const CHECK_MS = 20;
      const executor = new StallingExecutor();
      const checking = new BackgroundEvalRuns({ heartbeatMs: 60_000, cancelCheckMs: CHECK_MS, maxPerOrganization: 8 });
      const runner = new ReleaseEvaluationRunner({
        findReleaseInOrg: (id, org) => new ReleaseRepo(db).findByIdInOrg(id, org),
        findDatasetsForCapabilityInOrg: (capabilityId, org) => datasets.findByCapabilityIdInOrg(capabilityId, org),
        findCases: (id) => datasets.findCases(id),
        startReleaseRuns: (data, org) => evals.startReleaseRuns(data, org),
        updateRun: (id, data) => evals.updateRun(id, data),
        addResult: (data) => evals.addResult(data),
        endRuns: (ids, status, error) => evals.endRuns(ids, status, error),
        heartbeatRuns: (ids) => evals.heartbeatRuns(ids),
        anyRunRunning: (ids) => evals.anyRunRunning(ids),
      }, () => new EvaluationAgent(buildTestConfig()), executor, checking);
      const started = await runner.start(releaseId, ORG, 'u-starter');
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      await until(() => executor.started.length === 1);

      // Another server ends the runs; this one reads that at its next check and aborts the case in flight.
      const cancelledAt = performance.now();
      evals.endRuns(started.runs.map((run) => run.id), 'cancelled', 'cancelled by u-admin');
      expect(await started.done).toMatchObject({ kind: 'stopped' });
      const stoppedAfterMs = performance.now() - cancelledAt;

      expect(executor.aborted).toHaveLength(1);
      expect(stoppedAfterMs).toBeLessThan(CHECK_MS * 10);
      await checking.stop();
    });

    it('ends an evaluation its server stops as interrupted, after which the release can be evaluated again', async () => {
      const executor = new StallingExecutor();
      const background = new BackgroundEvalRuns();
      const started = await runnerOn(background, executor).start(releaseId, ORG);
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      await until(() => executor.started.length === 1);

      await background.stop();
      expect(await started.done).toMatchObject({ kind: 'stopped' });
      expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG).map((run) => [run.status, run.error]))
        .toEqual([['interrupted', EVAL_RUN_STOPPED_ERROR], ['interrupted', EVAL_RUN_STOPPED_ERROR]]);

      const next = new BackgroundEvalRuns();
      const restarted = await runnerOn(next, new StallingExecutor()).start(releaseId, ORG);
      expect(restarted.kind).toBe('started');
      await next.stop();
    });
  });

  describe('external runs', () => {
    let endpoint: Server;
    let url: string;
    let hold: ReturnType<typeof deferred>;

    beforeEach(async () => {
      hold = deferred();
      endpoint = createServer((request, response) => {
        void hold.promise.then(() => response.end('"complaint"'));
        request.resume();
      });
      await new Promise<void>((listening) => endpoint.listen(0, '127.0.0.1', () => listening()));
      url = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/actual`;
    });

    afterEach(async () => {
      hold.resolve();
      endpoint.closeAllConnections();
      await new Promise((closed) => endpoint.close(closed));
    });

    it('scores in the background and never scores the same run twice', async () => {
      const background = new BackgroundEvalRuns();
      const app = await appWith({ service: new EvalSuiteService(suites, new GatedGrader(), new HumanReviewRepo(db)), background });
      const releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      const run = evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG)!;

      const response = await app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: run.id, getActualUrl: url } });
      expect(response.statusCode).toBe(202);
      expect(response.json().run).toMatchObject({ id: run.id, status: 'running', total: 3, startedBy: 'u-starter' });
      const again = await app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: run.id, getActualUrl: url } });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ error: { code: 'EVAL_RUN_STARTED' } });
      // Another server cannot claim it either while this one scores it.
      expect(evals.claimRun(run.id, 'u-other', 3)).toBeNull();

      hold.resolve();
      await background.idle();
      expect(evals.findRunById(run.id)).toMatchObject({ status: 'passed', passed: 3, total: 3 });
      expect(evals.findResultsByRunId(run.id)).toHaveLength(3);
      await app.close();
    });

    it('lets the member who started an external run cancel it', async () => {
      const background = new BackgroundEvalRuns();
      const app = await appWith({ service: new EvalSuiteService(suites, new GatedGrader(), new HumanReviewRepo(db)), background });
      const releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      const run = evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG)!;
      await app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: run.id, getActualUrl: url } });

      const forbidden = await app.inject({ method: 'POST', url: `/api/eval-runs/${run.id}/cancel`, headers: { 'x-user': 'u-other' } });
      expect(forbidden.statusCode).toBe(403);
      const cancelled = await app.inject({ method: 'POST', url: `/api/eval-runs/${run.id}/cancel` });
      expect(cancelled.json().run).toMatchObject({ status: 'cancelled' });
      await background.idle();
      expect(evals.findRunById(run.id)).toMatchObject({ status: 'cancelled' });
      expect(evals.findResultsByRunId(run.id)).toEqual([]);
      await app.close();
    });
  });

  describe('external runs cancelled on another server', () => {
    let endpoint: Server;
    let url: string;
    let received: number;
    let aborted: number;

    beforeEach(async () => {
      received = 0;
      aborted = 0;
      // The endpoint never answers: the case is in flight until the run's signal aborts the request.
      endpoint = createServer((request) => {
        received += 1;
        request.on('close', () => { aborted += 1; });
      });
      await new Promise<void>((listening) => endpoint.listen(0, '127.0.0.1', () => listening()));
      url = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/actual`;
    });

    afterEach(async () => {
      endpoint.closeAllConnections();
      await new Promise((closed) => endpoint.close(closed));
    });

    it('stops within one cancel check, aborting the case in flight, without waiting for the heartbeat', async () => {
      const CHECK_MS = 20;
      const background = new BackgroundEvalRuns({ heartbeatMs: 60_000, cancelCheckMs: CHECK_MS });
      const app = await appWith({ service: new EvalSuiteService(suites, new GatedGrader(), new HumanReviewRepo(db)), background });
      const releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      const run = evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG)!;
      expect((await app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: run.id, getActualUrl: url } })).statusCode).toBe(202);
      await until(() => received === 1);

      const cancelledAt = performance.now();
      evals.endRuns([run.id], 'cancelled', 'cancelled by u-admin');
      await background.idle();
      const stoppedAfterMs = performance.now() - cancelledAt;

      expect(stoppedAfterMs).toBeLessThan(CHECK_MS * 10);
      await until(() => aborted === 1);
      expect(received).toBe(1);
      expect(evals.findRunById(run.id)).toMatchObject({ status: 'cancelled' });
      expect(evals.findResultsByRunId(run.id)).toEqual([]);
      await app.close();
    });
  });

  describe('the cap across servers', () => {
    /** One server's background runs, counting the organization's runs in the shared database. */
    const serverOver = (maxPerOrganization: number) =>
      new BackgroundEvalRuns({ heartbeatMs: 1_000, maxPerOrganization, capacity: new EvalRunCapacityRepo(db) });

    it('refuses a run on one server when the organization\'s runs on another fill the cap', async () => {
      const grader = new GatedGrader();
      const serverA = serverOver(2);
      const serverB = serverOver(2);
      const onA = new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, serverA);
      const onB = new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, serverB);

      expect(onA.start(suiteId, ORG, { trials }).kind).toBe('started');
      expect(onA.start(suiteId, ORG, { trials }).kind).toBe('started');
      // Server B works on nothing itself, yet the organization already has two runs working.
      expect(() => onB.start(suiteId, ORG, { trials })).toThrow(EvalRunCapacityError);
      expect(suites.listRunsInOrg(suiteId, ORG)).toHaveLength(2);

      // Another organization is not held back by this one's runs.
      expect(new EvalRunCapacityRepo(db).countRunningInOrg('org-2', new Date(0).toISOString())).toBe(0);

      // Once one of A's runs ends, B may start one.
      const [first] = suites.listRunsInOrg(suiteId, ORG);
      onA.cancel(ORG, first!.id, { userId: 'u-admin', admin: true });
      await until(() => suites.findRunInOrg(first!.id, ORG)?.status === 'cancelled');
      expect(onB.start(suiteId, ORG, { trials }).kind).toBe('started');

      const stopping = Promise.all([serverA.stop(), serverB.stop()]);
      grader.releaseAll();
      await stopping;
    });

    it('does not count a run whose server stopped beating, and counts a release evaluation once', () => {
      const versionId = suites.listVersions(suiteId)[0]!.id;
      const stale = new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS - 1_000).toISOString();
      suites.createRun({ id: 'run-dead', suiteId, suiteVersionId: versionId, n: 1, k: 1, startedAt: stale });
      const releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      const second = datasets.createInOrg({ capabilityId: 'cap-1', name: 'More' }, ORG)!.id;
      evals.startReleaseRuns({ releaseId, datasetIds: [datasetId, second], scorer: 'deterministic', startedBy: null, staleBefore: stale }, ORG);
      // An external run created but not started has no heartbeat and does not count.
      evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG);

      const staleBefore = new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString();
      expect(new EvalRunCapacityRepo(db).countRunningInOrg(ORG, staleBefore)).toBe(1);
    });

    it('counts external runs and release evaluations claimed on any server', async () => {
      const serverA = serverOver(1);
      const serverB = serverOver(1);
      const executor = new StallingExecutor();
      const manifest = buildLeafManifest({ metadata: { capabilityId: 'cap-1' }, evaluation: { datasets: [], scorers: ['deterministic'], passThreshold: 0.5 } });
      const releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(manifest), environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      const runner = new ReleaseEvaluationRunner({
        findReleaseInOrg: (id, org) => new ReleaseRepo(db).findByIdInOrg(id, org),
        findDatasetsForCapabilityInOrg: (capabilityId, org) => datasets.findByCapabilityIdInOrg(capabilityId, org),
        findCases: (id) => datasets.findCases(id),
        startReleaseRuns: (data, org) => evals.startReleaseRuns(data, org),
        updateRun: (id, data) => evals.updateRun(id, data),
        addResult: (data) => evals.addResult(data),
        endRuns: (ids, status, error) => evals.endRuns(ids, status, error),
        heartbeatRuns: (ids) => evals.heartbeatRuns(ids),
      }, () => new EvaluationAgent(buildTestConfig()), executor, serverA);
      expect((await runner.start(releaseId, ORG)).kind).toBe('started');

      const service = new EvalSuiteService(suites, new GatedGrader(), new HumanReviewRepo(db), suites, undefined, serverB);
      expect(() => service.start(suiteId, ORG, { trials })).toThrow(EvalRunCapacityError);
      const app = await appWith({ service, background: serverB });
      const external = evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG)!;
      const refused = await app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: external.id, getActualUrl: 'http://127.0.0.1:9/actual' } });
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ error: { code: 'EVAL_RUN_CAPACITY' } });
      // The refused claim recorded nothing: the run can still be started later.
      expect(evals.claimRun(external.id, 'u-starter', 3)).not.toBeNull();

      await serverA.stop();
      await app.close();
    });
  });

  describe('resuming a suite run', () => {
    let proposalId: string;

    beforeEach(() => {
      proposalId = new MutationProposalRepo(db).create({
        organizationId: ORG, sourceHash: 'src-hash', candidateHash: 'cand-hash', mutationKind: 'prompt', changes: {},
        rationale: 'r', expectedOutcome: 'e', authorType: 'system', authorId: 'evolver', risk: 'low', confidence: 0.5,
      }).id;
    });

    /** One server: its background runs, a suite service and an executed-run runner over the shared database. */
    async function server(executor: ScriptedExecutor, preconditions?: PreconditionCheck) {
      const background = new BackgroundEvalRuns({ capacity: new EvalRunCapacityRepo(db) });
      const service = new EvalSuiteService(suites, { create: (specs) => new GraderRunner(specs) }, new HumanReviewRepo(db), suites, undefined, background);
      const proposals = new MutationProposalRepo(db);
      const subjectRunner = new SuiteSubjectRunner({
        findProposalInOrg: (id, org) => proposals.findInOrg(id, org),
        findSuiteInOrg: (id, org) => suites.findByIdInOrg(id, org),
        findDatasetInOrg: (id, org) => datasets.findByIdInOrg(id, org),
        findCasesInOrg: (id, org) => datasets.findCasesInOrg(id, org),
        resolveManifest: async () => buildLeafManifest({ metadata: { capabilityId: 'cap-1' } }),
      }, executor, service, preconditions);
      const app = await appWith({ service, subjectRunner, background });
      return { background, app };
    }

    it('records no run and executes no case when a precondition of the suite\'s capability does not pass, answering 409', async () => {
      const preconditions = refusingPreconditions();
      const executor = new ScriptedExecutor();
      const gated = await server(executor, preconditions);

      const response = await gated.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/execute`, payload: { proposalId, subject: 'candidate', datasetId } });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual(PRECONDITION_FAILED_BODY);
      expect(preconditions.requests).toEqual([{ organizationId: ORG, capabilityId: 'cap-1', actorId: 'u-starter' }]);
      expect(suites.listRunsInOrg(suiteId, ORG)).toEqual([]);
      expect(executor.executed).toEqual([]);
      await gated.app.close();
    });

    it('leaves an interrupted run interrupted, executing nothing, when a precondition does not pass by the time it is resumed', async () => {
      const runId = await interruptedRun();
      const preconditions = refusingPreconditions();
      const executor = new ScriptedExecutor();
      const second = await server(executor, preconditions);

      const resumed = await second.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/resume`, headers: ASYNC });

      expect(resumed.statusCode).toBe(409);
      expect(resumed.json()).toEqual(PRECONDITION_FAILED_BODY);
      expect(executor.executed).toEqual([]);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted', completedTrials: 1 });
      await second.app.close();
    });

    /** Starts an executed run on `first`, lets it grade the first case, then stops that server mid-run. */
    async function interruptedRun(): Promise<string> {
      const executor = new ScriptedExecutor(new Set(['r1']));
      const first = await server(executor);
      const response = await first.app.inject({
        method: 'POST', url: `/api/eval-suites/${suiteId}/execute`, headers: ASYNC, payload: { proposalId, subject: 'candidate', datasetId },
      });
      const runId = response.json().run.id as string;
      expect(response.json().run).toMatchObject({ resumable: true });
      await until(() => executor.executed.length === 2);
      await first.background.stop();
      await first.app.close();
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted', completedTrials: 1 });
      return runId;
    }

    it('continues from the trials it graded, executing only the cases left', async () => {
      const runId = await interruptedRun();
      const executor = new ScriptedExecutor();
      const second = await server(executor);

      const resumed = await second.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/resume`, headers: ASYNC });
      expect(resumed.statusCode).toBe(202);
      expect(resumed.json().run).toMatchObject({ id: runId, status: 'running', completedTrials: 1, error: null, finishedAt: null });
      await second.background.idle();

      // The first case was graded before the interruption and is not executed again.
      expect(executor.executed).toEqual(['r1', 'r2']);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'completed', n: 3, completedTrials: 3, passed: true, rawScore: 1 });
      const results = suites.listTrialResults(runId);
      expect(results.map((result) => result.seq)).toEqual([0, 1, 2]);
      expect(results.map((result) => result.caseId)).toEqual(datasets.findCases(datasetId).map((testCase) => testCase.id));
      expect(results[0]!.graderResult).toMatchObject({ vetoedBy: [] });
      await second.app.close();
    });

    it('keeps an earlier attempt from recording anything once the run was resumed', async () => {
      const runId = await interruptedRun();
      expect(suites.resumeRun(runId)).toBe(2);
      // A server still working on the first attempt can neither beat, record nor end the run.
      expect(suites.heartbeatRun(runId, 1)).toBe(false);
      expect(suites.addTrialResult({ runId, attempt: 1, seq: 1, caseId: 'x', passed: true, weightedScore: 1, trial: {}, graderResult: {} })).toBe(false);
      expect(suites.failRun(runId, 'late failure', 1)).toBe(false);
      expect(suites.heartbeatRun(runId, 2)).toBe(true);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'running', completedTrials: 1 });
      // Only an interrupted run is taken back.
      expect(suites.resumeRun(runId)).toBeNull();
    });

    it('is for the member who started the run or an admin, and only once', async () => {
      const runId = await interruptedRun();
      const second = await server(new ScriptedExecutor());
      const url = `/api/eval-suites/${suiteId}/runs/${runId}/resume`;

      const other = await second.app.inject({ method: 'POST', url, headers: { ...ASYNC, 'x-user': 'u-other' } });
      expect(other.statusCode).toBe(403);
      expect(other.json()).toMatchObject({ error: { code: 'EVAL_RUN_RESUME_FORBIDDEN' } });

      const admin = await second.app.inject({ method: 'POST', url, headers: { ...ASYNC, 'x-user': 'u-admin', 'x-role': 'admin' } });
      expect(admin.statusCode).toBe(202);
      await second.background.idle();
      const again = await second.app.inject({ method: 'POST', url, headers: ASYNC });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ error: { code: 'EVAL_RUN_NOT_INTERRUPTED' } });
      await second.app.close();
    });

    it('refuses a run whose planned cases are gone, or whose trials a caller supplied', async () => {
      const runId = await interruptedRun();
      const second = await server(new ScriptedExecutor());
      const remaining = datasets.findCases(datasetId)[2]!;
      datasets.deleteCaseInOrg(remaining.id, datasetId, ORG);
      const gone = await second.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/resume`, headers: ASYNC });
      expect(gone.statusCode).toBe(422);
      expect(gone.json()).toMatchObject({ error: { code: 'EVAL_RUN_NOT_RESUMABLE' } });
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted' });

      const versionId = suites.listVersions(suiteId)[0]!.id;
      suites.createRun({ id: 'run-supplied', suiteId, suiteVersionId: versionId, n: 2, k: 1, startedAt: new Date().toISOString(), startedBy: 'u-starter' });
      suites.interruptRun('run-supplied', EVAL_RUN_STOPPED_ERROR);
      expect(suites.findRunInOrg('run-supplied', ORG)).toMatchObject({ resumable: false });
      const supplied = await second.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/run-supplied/resume`, headers: ASYNC });
      expect(supplied.statusCode).toBe(422);
      expect(supplied.json().error.message).toMatch(/supplied by its caller/);
      await second.app.close();
    });
  });

  describe('ending a run', () => {
    it('applies only while it runs, so a cancel and the run\'s own end never overwrite each other', () => {
      const versionId = suites.listVersions(suiteId)[0]!.id;
      suites.createRun({ id: 'run-1', suiteId, suiteVersionId: versionId, n: 1, k: 1, startedAt: new Date().toISOString() });
      expect(suites.cancelRun('run-1', 'cancelled by u-starter')).toBe(true);
      expect(suites.finishRun({ id: 'run-1', passAtK: 1, passHatK: 1, rawScore: 1, passed: true, borderlineCount: 0, finishedAt: new Date().toISOString() })).toBe(false);
      expect(suites.failRun('run-1', 'grader failed')).toBe(false);
      expect(suites.heartbeatRun('run-1')).toBe(false);
      expect(suites.findRunInOrg('run-1', ORG)).toMatchObject({ status: 'cancelled', passed: false, error: 'cancelled by u-starter' });

      const releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      const run = evals.createRun({ releaseId, datasetId, scorer: 'deterministic', source: 'release' }, ORG)!;
      expect(evals.endRuns([run.id], 'cancelled', 'cancelled by u-starter')).toEqual([run.id]);
      expect(evals.updateRun(run.id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 })).toBeNull();
      expect(evals.heartbeatRuns([run.id])).toBe(false);
      expect(evals.findRunById(run.id)).toMatchObject({ status: 'cancelled', score: 0 });
    });
  });

  describe('reconciliation', () => {
    it('ends runs whose server stopped beating as interrupted, and keeps live and unstarted ones', () => {
      const now = Date.now();
      const stale = new Date(now - EVAL_RUN_STALE_AFTER_MS - 1_000).toISOString();
      const versionId = suites.listVersions(suiteId)[0]!.id;
      suites.createRun({ id: 'run-dead', suiteId, suiteVersionId: versionId, n: 1, k: 1, startedAt: stale });
      suites.createRun({ id: 'run-live', suiteId, suiteVersionId: versionId, n: 1, k: 1, startedAt: new Date(now).toISOString() });
      const releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      const [dead] = evals.startReleaseRuns({ releaseId, datasetIds: [datasetId], scorer: 'deterministic', startedBy: null, staleBefore: stale }, ORG)!;
      db.prepare('UPDATE eval_runs SET heartbeat_at = ? WHERE id = ?').run(stale, dead!.id);
      const unstarted = evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG)!;

      expect(reconcileInterruptedEvalRuns([suites, evals], EVAL_RUN_STALE_AFTER_MS, now)).toBe(2);
      expect(suites.findRunInOrg('run-dead', ORG)).toMatchObject({ status: 'interrupted', error: EVAL_RUN_STOPPED_ERROR });
      expect(suites.findRunInOrg('run-live', ORG)).toMatchObject({ status: 'running' });
      expect(evals.findRunById(dead!.id)).toMatchObject({ status: 'interrupted', error: EVAL_RUN_STOPPED_ERROR });
      expect(evals.findRunById(unstarted.id)).toMatchObject({ status: 'running' });
    });
  });
});

describe('migration 109 (evaluation run lifecycle)', () => {
  it('gives the running rows left by request-bound runs a heartbeat, so reconciliation ends them', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const migrations = loadMigrationsFromDirectory(MIGRATIONS);
    applyMigrations(db, migrations.filter((migration) => migration.version < 109));
    const datasetId = seedCapability(db, ORG, 'cap-1').datasetId;
    const caseId = new DatasetRepo(db).addCaseInOrg(datasetId, ORG, { inputs: '{}', expected: '""' })!.id;
    const suiteId = new EvalSuiteRepo(db).createInOrg({
      capabilityId: 'cap-1', repositoryId: null, name: 'S', description: null, passThreshold: 0.5, borderlineBand: 0, createdBy: 'api', initialGraders: [], notes: null,
    }, ORG)!.suite;
    const at = '2026-01-01T00:00:00.000Z';
    db.prepare(`INSERT INTO eval_suite_runs (id, suite_id, suite_version_id, n, k, status, started_at) VALUES ('suite-run', ?, ?, 1, 1, 'running', ?)`)
      .run(suiteId.id, new EvalSuiteRepo(db).listVersions(suiteId.id)[0]!.id, at);
    const releaseId = new ReleaseRepo(db).create({
      capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
    }).id;
    const insertRun = db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, source, scorer, status, started_at) VALUES (?, ?, ?, ?, 'deterministic', 'running', ?)`);
    insertRun.run('release-run', releaseId, datasetId, 'release', at);
    insertRun.run('scored-external', releaseId, datasetId, 'external', at);
    insertRun.run('unstarted-external', releaseId, datasetId, 'external', at);
    db.prepare(`INSERT INTO eval_results (id, run_id, case_id, seq, passed) VALUES ('res', 'scored-external', ?, 0, 1)`).run(caseId);

    applyMigrations(db, migrations);
    expect(() => db.prepare(`UPDATE eval_suite_runs SET status = 'bogus' WHERE id = 'suite-run'`).run()).toThrow(/CHECK constraint/);
    expect(reconcileInterruptedEvalRuns([new EvalSuiteRepo(db), new EvalRepo(db)])).toBe(3);
    const evals = new EvalRepo(db);
    expect(new EvalSuiteRepo(db).findRunInOrg('suite-run', ORG)).toMatchObject({ status: 'interrupted' });
    expect(evals.findRunById('release-run')).toMatchObject({ status: 'interrupted' });
    expect(evals.findRunById('scored-external')).toMatchObject({ status: 'interrupted' });
    // An external run that never recorded a result may still be started.
    expect(evals.findRunById('unstarted-external')).toMatchObject({ status: 'running' });
    db.close();
  });
});
