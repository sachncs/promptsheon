import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrationsFromDirectory, type DatasetCase, type Manifest, type OrgRole } from '@promptsheon/shared';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/executor.js';
import { BackgroundEvalRuns, EVAL_RUN_STALE_AFTER_MS, EVAL_RUN_STOPPED_ERROR } from '../src/application/background-eval-runs.js';
import { continuedTally, currentRemainderOf, remainderOf } from '../src/application/eval-run-resume.js';
import { EvalSuiteService, MAX_KEPT_SUPPLIED_TRIALS_BYTES, type EvalTrial, type GraderFactory } from '../src/application/eval-suite-service.js';
import { ReleaseEvaluationRunner, type ReleaseEvaluationResumeStore } from '../src/application/release-evaluation-runner.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalRepo } from '../src/repos/eval.js';
import { EvalSuiteRepo, HumanReviewRepo } from '../src/repos/eval-suite.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { registerEvalRoutes } from '../src/routes/eval.js';
import { registerEvalSuiteRoutes } from '../src/routes/eval-suite.js';
import { RetentionSweeper } from '../src/scheduler/retention-sweeper.js';
import { seedCapability } from './application/release-fixtures.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));
const ORG = 'org-1';
const ASYNC = { prefer: 'respond-async' };
/** What one case's execution costs in the release evaluations below. */
const CASE_COST_USD = 0.25;

/** Resolves once `condition` holds, checking every few milliseconds. */
async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((settle) => setTimeout(settle, 5));
  }
}

/**
 * A grader that grades the first `free` trials at once and holds every later
 * one until the run's signal aborts, so a run can be cut short after exactly
 * the trials the test chose. Each trial it grades passes.
 */
class HoldingGrader implements GraderFactory {
  readonly graded: string[] = [];
  held = 0;

  constructor(private free: number) {}

  create(_specs: unknown, _organizationId: string, signal?: AbortSignal): { run(input: EvalTrial): Promise<{ results: Array<{ evaluated: boolean }>; weightedScore: number; passed: boolean }> } {
    return {
      run: async (trial) => {
        if (this.free <= 0) {
          this.held += 1;
          await new Promise<void>((settle) => signal?.addEventListener('abort', () => settle(), { once: true }));
          throw new Error('aborted');
        }
        this.free -= 1;
        this.graded.push(trial.caseId);
        return { results: [{ evaluated: true }], weightedScore: 1, passed: true };
      },
    };
  }
}

/**
 * Stands in for the manifest executor at its boundary: records the review of
 * each case it executes, each costing {@link CASE_COST_USD}, and holds the
 * executions of `stalled` reviews until their signal aborts (a shutdown).
 */
class CostedExecutor {
  readonly executed: string[] = [];

  constructor(private readonly stalled: ReadonlySet<string> = new Set()) {}

  async execute(_manifestHash: string, _manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace> {
    const review = String(options.inputs['review']);
    this.executed.push(review);
    if (this.stalled.has(review)) {
      await new Promise<void>((settle) => options.signal?.addEventListener('abort', () => settle(), { once: true }));
      throw new Error('aborted');
    }
    return { status: 'completed', totalCost: CASE_COST_USD, nodeResults: { leaf: { output: '"complaint"', toolCalls: [] } } } as unknown as ExecutionTrace;
  }
}

describe('resuming interrupted evaluation runs', () => {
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

  /**
   * Ages the run past the organization's retention and runs the retention
   * sweep, which deletes the results the run recorded but keeps the run.
   */
  function sweepResultsOf(table: 'eval_runs' | 'eval_suite_runs', runId: string): void {
    db.prepare(`UPDATE ${table} SET started_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(runId);
    new RetentionSweeper(db, { append: () => undefined }).sweepOnce(ORG);
  }

  /**
   * One server's routes over `repo` (the shared eval runs by default), with
   * no executed-run runner; requests act as the member named by the x-user
   * and x-role headers.
   */
  async function serverWith(grader: GraderFactory, repo: EvalRepo = evals): Promise<{ app: FastifyInstance; background: BackgroundEvalRuns; service: EvalSuiteService }> {
    const background = new BackgroundEvalRuns();
    const service = new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, background);
    const app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      const role = (request.headers['x-role'] as OrgRole | undefined) ?? 'editor';
      request.orgContext = testOrgContext(ORG, role, (request.headers['x-user'] as string | undefined) ?? 'u-starter');
      done();
    });
    registerEvalSuiteRoutes(app, { suiteRepo: suites, humanReviewRepo: new HumanReviewRepo(db), datasets, suiteExecution: service });
    registerEvalRoutes(app, repo, new EvaluationAgent(buildTestConfig()), { allowedHosts: [], allowPrivateNetworks: true }, datasets, undefined, background);
    await app.ready();
    return { app, background, service };
  }

  describe('a suite run whose trials a caller supplied', () => {
    const trials = [{ caseId: 'c1', output: 'complaint' }, { caseId: 'c2', output: 'complaint', transcript: 't2' }, { caseId: 'c3', output: 'complaint' }];

    /** Starts a supplied run on one server, lets it grade the first trial, then stops that server mid-run. */
    async function interruptedRun(): Promise<string> {
      const grader = new HoldingGrader(1);
      const first = await serverWith(grader);
      const response = await first.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/run`, headers: ASYNC, payload: { trials } });
      const runId = response.json().run.id as string;
      expect(response.json().run).toMatchObject({ resumable: true });
      await until(() => grader.held === 1);
      await first.background.stop();
      await first.app.close();
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted', completedTrials: 1, resumable: true });
      return runId;
    }

    it('keeps the trials and grades only the ones it had not graded, with no executed-run runner configured', async () => {
      const runId = await interruptedRun();
      const grader = new HoldingGrader(Number.POSITIVE_INFINITY);
      const second = await serverWith(grader);

      const resumed = await second.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/resume`, headers: ASYNC });
      expect(resumed.statusCode).toBe(202);
      expect(resumed.json().run).toMatchObject({ id: runId, status: 'running', completedTrials: 1 });
      await second.background.idle();

      // The first trial was graded before the interruption and is not graded again.
      expect(grader.graded).toEqual(['c2', 'c3']);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'completed', n: 3, completedTrials: 3, passed: true, rawScore: 1 });
      const results = suites.listTrialResults(runId);
      expect(results.map((result) => [result.seq, result.caseId])).toEqual([[0, 'c1'], [1, 'c2'], [2, 'c3']]);
      // The kept trial is graded as it was supplied, every field included.
      expect(results[1]!.trial).toEqual({ caseId: 'c2', output: 'complaint', transcript: 't2' });
      // A run that completed never runs again, so it no longer keeps what it was given.
      expect(suites.suppliedTrialsInOrg(runId, ORG)).toBeNull();
      await second.app.close();
    });

    it('keeps what it graded through a retention sweep while resumed, though it first started before the horizon', async () => {
      const runId = await interruptedRun();
      // A resumed run keeps the start it first had, so it can be resumed past the organization's horizon.
      db.prepare(`UPDATE eval_suite_runs SET started_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(runId);
      const grader = new HoldingGrader(1);
      const second = await serverWith(grader);
      const resumed = await second.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/resume`, headers: ASYNC });
      expect(resumed.statusCode).toBe(202);
      await until(() => grader.held === 1);

      const sweeper = new RetentionSweeper(db, { append: () => undefined });
      sweeper.sweepOnce(ORG);
      expect(suites.listTrialResults(runId).map((result) => result.caseId)).toEqual(['c1', 'c2']);
      expect(suites.suppliedTrialsInOrg(runId, ORG)).toHaveLength(3);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'running', resumable: true });
      expect(suites.findRunInOrg(runId, ORG)).not.toHaveProperty('resultsPurgedAt');

      // Once it ends, it is past the horizon like any other run.
      await second.background.stop();
      await second.app.close();
      sweeper.sweepOnce(ORG);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted', resumable: false, resultsPurgedAt: expect.any(String) });
    });

    it('is resumed only within the run\'s own organization', async () => {
      const runId = await interruptedRun();
      const { service, background } = await serverWith(new HoldingGrader(Number.POSITIVE_INFINITY));
      expect(await service.resume('org-2', suiteId, runId, { userId: 'u-admin', admin: true })).toEqual({ kind: 'run-not-found' });
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted' });
      await background.stop();
    });

    it('is refused once retention deleted the trials it graded, rather than graded and charged again', async () => {
      const runId = await interruptedRun();
      sweepResultsOf('eval_suite_runs', runId);
      expect(suites.listTrialResults(runId)).toEqual([]);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted', resumable: false, resultsPurgedAt: expect.any(String) });

      const grader = new HoldingGrader(Number.POSITIVE_INFINITY);
      const second = await serverWith(grader);
      const refused = await second.app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/resume`, headers: ASYNC });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'EVAL_RUN_RESULTS_PURGED', message: expect.stringMatching(/retention/) } });
      expect(grader.graded).toEqual([]);
      expect(suites.findRunInOrg(runId, ORG)).toMatchObject({ status: 'interrupted' });
      // Nor can a request that read the run before its trials went take it back to running.
      expect(suites.resumeRun(runId)).toBeNull();
      await second.app.close();
    });

    it('keeps the trials only while the run may still run: dropped on completion, failure or cancel, kept on interruption', () => {
      const versionId = suites.listVersions(suiteId)[0]!.id;
      const kept = [{ caseId: 'c1', output: 'x' }];
      const create = (id: string) => suites.createRun({ id, suiteId, suiteVersionId: versionId, n: 1, k: 1, startedAt: new Date().toISOString(), suppliedTrials: kept });
      create('run-done');
      suites.finishRun({ id: 'run-done', passAtK: 1, passHatK: 1, rawScore: 1, passed: true, borderlineCount: 0, finishedAt: new Date().toISOString() });
      create('run-failed');
      suites.failRun('run-failed', 'grader failed');
      create('run-cancelled');
      suites.cancelRun('run-cancelled', 'cancelled by u-starter');
      create('run-interrupted');
      suites.interruptRun('run-interrupted', EVAL_RUN_STOPPED_ERROR);

      for (const id of ['run-done', 'run-failed', 'run-cancelled']) {
        expect(suites.suppliedTrialsInOrg(id, ORG)).toBeNull();
        expect(suites.findRunInOrg(id, ORG)).toMatchObject({ resumable: false });
      }
      expect(suites.suppliedTrialsInOrg('run-interrupted', ORG)).toEqual(kept);
      expect(suites.findRunInOrg('run-interrupted', ORG)).toMatchObject({ resumable: true });
    });

    it('keeps no more than the request body limit, so a run given more cannot be resumed', async () => {
      const grader = new HoldingGrader(0);
      const { service, background } = await serverWith(grader);
      const huge = 'x'.repeat(MAX_KEPT_SUPPLIED_TRIALS_BYTES);
      const started = service.start(suiteId, ORG, { trials: [{ caseId: 'big', output: huge }], startedBy: 'u-starter' });
      if (started.kind !== 'started') throw new Error('run did not start');
      expect(suites.findRunInOrg(started.runId, ORG)).toMatchObject({ resumable: false });
      expect(suites.suppliedTrialsInOrg(started.runId, ORG)).toBeNull();
      await until(() => grader.held === 1);
      await background.stop();

      const again = new EvalSuiteService(suites, grader, new HumanReviewRepo(db), suites, undefined, new BackgroundEvalRuns());
      expect(await again.resume(ORG, suiteId, started.runId, { userId: 'u-starter', admin: false }))
        .toMatchObject({ kind: 'not-resumable', reason: expect.stringMatching(/supplied by its caller were not kept/) });
    });

    it('keeps trials just within the limit', async () => {
      const { service, background } = await serverWith(new HoldingGrader(0));
      // The serialized array adds the field names, quotes and braces around the output.
      const overhead = Buffer.byteLength(JSON.stringify([{ caseId: 'fit', output: '' }]));
      const started = service.start(suiteId, ORG, { trials: [{ caseId: 'fit', output: 'x'.repeat(MAX_KEPT_SUPPLIED_TRIALS_BYTES - overhead) }] });
      if (started.kind !== 'started') throw new Error('run did not start');
      expect(suites.findRunInOrg(started.runId, ORG)).toMatchObject({ resumable: true });
      await background.stop();
    });
  });

  describe('an external run', () => {
    let endpoint: Server;
    let url: string;
    /** How many more requests the endpoint answers at once; later ones wait until their caller gives up. */
    let answerable: number;
    let answered: string[];
    /** Requests the endpoint has read in full, answered or held. */
    let received: number;
    let releaseId: string;

    beforeEach(async () => {
      answerable = 1;
      answered = [];
      received = 0;
      endpoint = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        request.on('end', () => {
          received += 1;
          if (answerable <= 0) return;
          answerable -= 1;
          answered.push(String((JSON.parse(body) as { review: unknown }).review));
          response.end('"complaint"');
        });
      });
      await new Promise<void>((listening) => endpoint.listen(0, '127.0.0.1', () => listening()));
      url = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/actual`;
      releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
    });

    afterEach(async () => {
      endpoint.closeAllConnections();
      await new Promise((closed) => endpoint.close(closed));
    });

    /** Starts an external run on one server, lets it score the first case, then stops that server mid-run. */
    async function interruptedRun(): Promise<string> {
      const first = await serverWith(new HoldingGrader(0));
      const run = evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG)!;
      const started = await first.app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: run.id, getActualUrl: url } });
      expect(started.statusCode).toBe(202);
      await until(() => evals.findResultsByRunId(run.id).length === 1);
      // Stop only once the endpoint holds the request for the second case: read later, after a
      // test lets the endpoint answer, it would be answered for a server that has already stopped.
      await until(() => received === 2);
      await first.background.stop();
      await first.app.close();
      expect(evals.findRunById(run.id)).toMatchObject({ status: 'interrupted', error: EVAL_RUN_STOPPED_ERROR });
      return run.id;
    }

    it('continues as a new run that scores only the cases left, over every case of the run', async () => {
      const runId = await interruptedRun();
      answerable = Number.POSITIVE_INFINITY;
      const second = await serverWith(new HoldingGrader(0));

      const resumed = await second.app.inject({ method: 'POST', url: `/api/eval-runs/${runId}/resume`, headers: ASYNC, payload: { getActualUrl: url } });
      expect(resumed.statusCode).toBe(202);
      const continuation = resumed.json().run as { id: string };
      expect(continuation.id).not.toBe(runId);
      expect(resumed.headers['location']).toBe(`/api/eval-runs/${continuation.id}`);
      expect(resumed.json().run).toMatchObject({ status: 'running', startedBy: 'u-starter', total: 3, resumedFrom: runId });
      await second.background.idle();

      // The first case was scored before the interruption, so its endpoint is not called for it again.
      expect(answered).toEqual(['r0', 'r1', 'r2']);
      expect(evals.findRunById(continuation.id)).toMatchObject({ status: 'passed', passed: 3, failed: 0, total: 3, score: 1 });
      expect(evals.findResultsByRunId(continuation.id).map((result) => result.caseId))
        .toEqual(datasets.findCases(datasetId).map((testCase) => testCase.id));
      expect(evals.findRunById(runId)).toMatchObject({ status: 'interrupted', resumedAs: continuation.id });
      // A server still working on the interrupted run cannot beat for it, so it stops instead of scoring alongside.
      expect(evals.heartbeatRuns([runId])).toBe(false);

      const again = await second.app.inject({ method: 'POST', url: `/api/eval-runs/${runId}/resume`, headers: ASYNC, payload: { getActualUrl: url } });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ error: { code: 'EVAL_RUN_NOT_INTERRUPTED' } });
      // Nor can a request that read the run before it was continued take it over again.
      expect(evals.resumeExternalRun(runId, 'continuation-2', 'u-starter', ORG)).toBeNull();
      expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG)).toHaveLength(2);
      await second.app.close();
    });

    it('is continued only within the run\'s own organization', async () => {
      const runId = await interruptedRun();
      expect(evals.resumeExternalRun(runId, 'continuation-1', 'u-starter', 'org-2')).toBeNull();
      expect(evals.findRunById(runId)).toMatchObject({ status: 'interrupted' });
      expect(evals.findRunById('continuation-1')).toBeNull();
    });

    it('counts the cases the interrupted run failed toward the continued run', async () => {
      const runId = await interruptedRun();
      db.prepare('UPDATE eval_results SET passed = 0 WHERE run_id = ?').run(runId);
      answerable = Number.POSITIVE_INFINITY;
      const second = await serverWith(new HoldingGrader(0));
      const resumed = await second.app.inject({ method: 'POST', url: `/api/eval-runs/${runId}/resume`, payload: { getActualUrl: url } });
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json()).toMatchObject({ status: 'failed', passed: 2, failed: 1, total: 3 });
      await second.app.close();
    });

    it('is for the member who started the run or an admin, and refuses a run whose cases left are gone', async () => {
      const runId = await interruptedRun();
      const second = await serverWith(new HoldingGrader(0));
      const resume = (headers: Record<string, string> = {}) =>
        second.app.inject({ method: 'POST', url: `/api/eval-runs/${runId}/resume`, headers: { ...ASYNC, ...headers }, payload: { getActualUrl: url } });

      const other = await resume({ 'x-user': 'u-other' });
      expect(other.statusCode).toBe(403);
      expect(other.json()).toMatchObject({ error: { code: 'EVAL_RUN_RESUME_FORBIDDEN' } });

      const last = datasets.findCases(datasetId)[2]!;
      datasets.deleteCaseInOrg(last.id, datasetId, ORG);
      const gone = await resume({ 'x-user': 'u-admin', 'x-role': 'admin' });
      expect(gone.statusCode).toBe(422);
      expect(gone.json()).toMatchObject({ error: { code: 'EVAL_RUN_NOT_RESUMABLE' } });
      expect(evals.findRunById(runId)).toMatchObject({ status: 'interrupted' });
      expect(evals.findRunById(runId)).not.toHaveProperty('resumedAs');
      await second.app.close();
    });

    it('is refused once retention deleted the results it scored, rather than scored and charged again', async () => {
      const runId = await interruptedRun();
      sweepResultsOf('eval_runs', runId);
      expect(evals.findResultsByRunId(runId)).toEqual([]);
      // Its lost results are why it cannot be resumed, said first, even when a case it had left is gone too.
      datasets.deleteCaseInOrg(datasets.findCases(datasetId)[2]!.id, datasetId, ORG);
      answerable = Number.POSITIVE_INFINITY;
      const calls = answered.length;
      const second = await serverWith(new HoldingGrader(0));

      const refused = await second.app.inject({ method: 'POST', url: `/api/eval-runs/${runId}/resume`, headers: ASYNC, payload: { getActualUrl: url } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'EVAL_RUN_RESULTS_PURGED', message: expect.stringMatching(/retention/) } });
      expect(answered).toHaveLength(calls);
      expect(evals.findRunById(runId)).toMatchObject({ status: 'interrupted', resultsPurgedAt: expect.any(String) });
      expect(evals.findRunById(runId)).not.toHaveProperty('resumedAs');
      // Nor can a request that read its results before they went continue it.
      expect(evals.resumeExternalRun(runId, 'continuation-1', 'u-starter', ORG)).toBeNull();
      expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG)).toHaveLength(1);
      await second.app.close();
    });

    it('keeps what it scored through a retention sweep while it runs, however long ago it started', async () => {
      const first = await serverWith(new HoldingGrader(0));
      const run = evals.createRun({ releaseId, datasetId, scorer: 'deterministic' }, ORG)!;
      const started = await first.app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: run.id, getActualUrl: url } });
      expect(started.statusCode).toBe(202);
      await until(() => evals.findResultsByRunId(run.id).length === 1);

      sweepResultsOf('eval_runs', run.id);
      expect(evals.findResultsByRunId(run.id)).toHaveLength(1);
      expect(evals.findRunById(run.id)).toMatchObject({ status: 'running' });
      expect(evals.findRunById(run.id)).not.toHaveProperty('resultsPurgedAt');
      await first.background.stop();
      await first.app.close();
      // Cut short, it can still be resumed from the case it scored.
      expect(evals.findRunById(run.id)).toMatchObject({ status: 'interrupted' });
      expect(evals.findRunById(run.id)).not.toHaveProperty('resultsPurgedAt');
    });

    /** Eval runs whose `resumeExternalRun` first lets `race` act on the run, as a request landing between the route's read and its claim. */
    class RacedEvalRepo extends EvalRepo {
      constructor(private readonly race: (id: string) => void) {
        super(db);
      }

      override resumeExternalRun(id: string, continuationId: string, startedBy: string | null, organizationId: string): ReturnType<EvalRepo['resumeExternalRun']> {
        this.race(id);
        return super.resumeExternalRun(id, continuationId, startedBy, organizationId);
      }
    }

    it.each([
      ['the retention sweep purges its results', 'EVAL_RUN_RESULTS_PURGED', /retention/, (id: string) => sweepResultsOf('eval_runs', id)],
      ['another request resumes it', 'EVAL_RUN_NOT_INTERRUPTED', /another request/, (id: string) => { evals.resumeExternalRun(id, 'continuation-other', 'u-starter', ORG); }],
    ])('says why, scoring nothing, when %s between the read and the claim', async (_name, code, message, race) => {
      const runId = await interruptedRun();
      answerable = Number.POSITIVE_INFINITY;
      const calls = answered.length;
      const second = await serverWith(new HoldingGrader(0), new RacedEvalRepo(race));

      const refused = await second.app.inject({ method: 'POST', url: `/api/eval-runs/${runId}/resume`, headers: ASYNC, payload: { getActualUrl: url } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code, message: expect.stringMatching(message) } });
      expect(answered).toHaveLength(calls);
      // Only the run, and the other request's continuation when there was one: this request recorded none.
      expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG).filter((run) => run.resumedFrom === runId && run.id !== 'continuation-other')).toEqual([]);
      await second.app.close();
    });

    it('leaves release runs to their release evaluation', async () => {
      const [run] = evals.startReleaseRuns({ releaseId, datasetIds: [datasetId], scorer: 'deterministic', startedBy: 'u-starter', staleBefore: new Date().toISOString() }, ORG)!;
      evals.endRuns([run!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
      const second = await serverWith(new HoldingGrader(0));
      const refused = await second.app.inject({ method: 'POST', url: `/api/eval-runs/${run!.id}/resume`, payload: { getActualUrl: url } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'EVAL_RUN_NOT_EXTERNAL' } });
      await second.app.close();
    });
  });

  describe('a release evaluation', () => {
    let releaseId: string;
    let secondDatasetId: string;

    beforeEach(() => {
      const manifest = buildLeafManifest({ metadata: { capabilityId: 'cap-1' }, evaluation: { datasets: [], scorers: ['deterministic'], passThreshold: 0.5 } });
      releaseId = new ReleaseRepo(db).create({
        capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(manifest), environment: 'dev', createdBy: 'api', canaryPercent: 0,
      }).id;
      secondDatasetId = datasets.createInOrg({ capabilityId: 'cap-1', name: 'More' }, ORG)!.id;
      datasets.addCaseInOrg(secondDatasetId, ORG, { inputs: JSON.stringify({ review: 's0' }), expected: '"complaint"' });
    });

    /** A runner on its own server (its own background runs) over the shared database, continuing interrupted evaluations through `resumes`. */
    const runnerOn = (background: BackgroundEvalRuns, executor: CostedExecutor, resumes: ReleaseEvaluationResumeStore = evals) => new ReleaseEvaluationRunner({
      findReleaseInOrg: (id, org) => new ReleaseRepo(db).findByIdInOrg(id, org),
      findDatasetsForCapabilityInOrg: (capabilityId, org) => datasets.findByCapabilityIdInOrg(capabilityId, org),
      findCases: (id) => datasets.findCases(id),
      startReleaseRuns: (data, org) => evals.startReleaseRuns(data, org),
      updateRun: (id, data) => evals.updateRun(id, data),
      addResult: (data) => evals.addResult(data),
      endRuns: (ids, status, error) => evals.endRuns(ids, status, error),
      heartbeatRuns: (ids) => evals.heartbeatRuns(ids),
      anyRunRunning: (ids) => evals.anyRunRunning(ids),
    }, () => new EvaluationAgent(buildTestConfig()), executor, background, resumes);

    /** The run of `dataset` among the release's runs that no continuation took over. */
    const currentRunOf = (dataset: string) => evals.findRunsByReleaseIdInOrg(releaseId, ORG).find((run) => run.datasetId === dataset && run.resumedAs === undefined);

    it('continues from the cases it scored when its server stopped, executing and charging only the cases left', async () => {
      const first = new BackgroundEvalRuns();
      const stalling = new CostedExecutor(new Set(['r1']));
      const started = await runnerOn(first, stalling).start(releaseId, ORG, 'u-starter');
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      await until(() => stalling.executed.includes('r1'));
      await first.stop();
      const interrupted = await started.done;
      expect(interrupted).toMatchObject({ kind: 'stopped' });
      // Datasets run in no fixed order: the other one either finished before r1 stalled, or never started.
      const cutShort = started.runs.find((run) => run.datasetId === datasetId)!;
      const other = started.runs.find((run) => run.datasetId === secondDatasetId)!;
      expect(evals.findRunById(cutShort.id)).toMatchObject({ status: 'interrupted' });
      expect(evals.findResultsByRunId(cutShort.id)).toHaveLength(1);
      const otherFinished = evals.findRunById(other.id)?.status === 'passed';
      const interruptedIds = otherFinished ? [cutShort.id] : [cutShort.id, other.id];

      const second = new BackgroundEvalRuns();
      const executor = new CostedExecutor();
      const resumed = await runnerOn(second, executor).start(releaseId, ORG, 'u-other');
      if (resumed.kind !== 'started') throw new Error('evaluation did not resume');
      expect(resumed.runs.map((run) => run.resumedFrom).sort()).toEqual([...interruptedIds].sort());
      const outcome = await resumed.done;

      // r0 was scored before the stop (and s0 too, when its dataset finished): neither is executed nor paid for again.
      const left = otherFinished ? ['r1', 'r2'] : ['r1', 'r2', 's0'];
      expect(executor.executed.sort()).toEqual(left);
      expect(outcome).toMatchObject({ kind: 'completed', costUsd: left.length * CASE_COST_USD });
      expect(currentRunOf(datasetId)).toMatchObject({ status: 'passed', passed: 3, total: 3, startedBy: 'u-other' });
      expect(currentRunOf(secondDatasetId)).toMatchObject({ status: 'passed', passed: 1, total: 1 });
      expect(evals.findResultsByRunId(currentRunOf(datasetId)!.id)).toHaveLength(3);
      expect(interruptedIds.map((id) => evals.findRunById(id)?.resumedAs).sort()).toEqual(resumed.runs.map((run) => run.id).sort());
    });

    it('continues only the datasets it had not finished', async () => {
      const [done, cut] = evals.startReleaseRuns({
        releaseId, datasetIds: [datasetId, secondDatasetId], scorer: 'deterministic', startedBy: null, staleBefore: new Date().toISOString(),
        plannedCaseIds: { [datasetId]: datasets.findCases(datasetId).map((c) => c.id), [secondDatasetId]: datasets.findCases(secondDatasetId).map((c) => c.id) },
      }, ORG)!;
      evals.updateRun(done!.id, { status: 'passed', score: 1, passed: 3, failed: 0, total: 3 });
      evals.endRuns([cut!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);

      const background = new BackgroundEvalRuns();
      const executor = new CostedExecutor();
      const resumed = await runnerOn(background, executor).start(releaseId, ORG);
      if (resumed.kind !== 'started') throw new Error('evaluation did not resume');
      expect(resumed.runs.map((run) => run.resumedFrom)).toEqual([cut!.id]);
      expect(await resumed.done).toMatchObject({ kind: 'completed', costUsd: CASE_COST_USD });
      expect(executor.executed).toEqual(['s0']);
      expect(evals.findRunById(done!.id)).toMatchObject({ status: 'passed' });
    });

    it('continues a continuation cut short in turn, from every case either run scored', async () => {
      const [done, cut] = evals.startReleaseRuns({
        releaseId, datasetIds: [secondDatasetId, datasetId], scorer: 'deterministic', startedBy: null, staleBefore: new Date().toISOString(),
        plannedCaseIds: { [datasetId]: datasets.findCases(datasetId).map((c) => c.id), [secondDatasetId]: datasets.findCases(secondDatasetId).map((c) => c.id) },
      }, ORG)!;
      evals.updateRun(done!.id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 });
      const [first] = datasets.findCases(datasetId);
      evals.addResult({ runId: cut!.id, caseId: first!.id, seq: first!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
      evals.endRuns([cut!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
      const staleBefore = new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString();
      const [continuation] = evals.resumeReleaseRuns({ releaseId, runIds: [cut!.id], startedBy: null, staleBefore }, ORG)!;
      evals.endRuns([continuation!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);

      const executor = new CostedExecutor();
      const resumed = await runnerOn(new BackgroundEvalRuns(), executor).start(releaseId, ORG);
      if (resumed.kind !== 'started') throw new Error('evaluation did not resume');
      expect(resumed.runs.map((run) => run.resumedFrom)).toEqual([continuation!.id]);
      expect(await resumed.done).toMatchObject({ kind: 'completed', costUsd: 2 * CASE_COST_USD });
      expect(executor.executed.sort()).toEqual(['r1', 'r2']);
      expect(currentRunOf(datasetId)).toMatchObject({ status: 'passed', passed: 3, total: 3 });
    });

    /** Records an evaluation of both datasets, each run planning its dataset's cases as they are now. */
    const recordEvaluation = () => evals.startReleaseRuns({
      releaseId, datasetIds: [datasetId, secondDatasetId], scorer: 'deterministic', startedBy: null, staleBefore: new Date().toISOString(),
      plannedCaseIds: { [datasetId]: datasets.findCases(datasetId).map((c) => c.id), [secondDatasetId]: datasets.findCases(secondDatasetId).map((c) => c.id) },
    }, ORG)!;

    it.each([
      ['a run of it was cancelled', /ended cancelled/, (ids: string[]) => { evals.endRuns([ids[0]!], 'cancelled', 'cancelled by u-starter'); evals.endRuns([ids[1]!], 'interrupted', EVAL_RUN_STOPPED_ERROR); }],
      ['a dataset was added since', /datasets changed/, (ids: string[]) => {
        evals.endRuns(ids, 'interrupted', EVAL_RUN_STOPPED_ERROR);
        const added = datasets.createInOrg({ capabilityId: 'cap-1', name: 'Added' }, ORG)!.id;
        datasets.addCaseInOrg(added, ORG, { inputs: JSON.stringify({ review: 'a0' }), expected: '"complaint"' });
      }],
      ['nothing of it was interrupted', undefined, (ids: string[]) => {
        for (const id of ids) evals.updateRun(id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 });
      }],
    ])('starts again when %s, saying why only when it was cut short', async (_name, reason: RegExp | undefined, change: (ids: string[]) => void) => {
      change(recordEvaluation().map((run) => run.id));

      const background = new BackgroundEvalRuns();
      const started = await runnerOn(background, new CostedExecutor()).start(releaseId, ORG);
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      expect(started.runs.every((run) => run.resumedFrom === undefined)).toBe(true);
      expect(started.runs).toHaveLength(datasets.findByCapabilityIdInOrg('cap-1', ORG).length);
      if (reason) expect(started.freshStartReason).toMatch(reason);
      else expect(started).not.toHaveProperty('freshStartReason');
      await started.done;
      // The reason is kept on every run of the new evaluation, so a later read still says why.
      for (const run of started.runs) {
        const stored = evals.findRunById(run.id)!;
        if (reason) {
          expect(run.freshStartReason).toBe(started.freshStartReason);
          expect(stored.freshStartReason).toBe(started.freshStartReason);
        } else {
          expect(run).not.toHaveProperty('freshStartReason');
          expect(stored).not.toHaveProperty('freshStartReason');
        }
      }
    });

    it('starts again, saying why, once retention deleted what its interrupted run scored, rather than continuing as if it had scored nothing', async () => {
      const [cut, done] = recordEvaluation();
      const [first] = datasets.findCases(datasetId);
      evals.addResult({ runId: cut!.id, caseId: first!.id, seq: first!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
      evals.endRuns([cut!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
      evals.updateRun(done!.id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 });
      sweepResultsOf('eval_runs', cut!.id);

      const executor = new CostedExecutor();
      const started = await runnerOn(new BackgroundEvalRuns(), executor).start(releaseId, ORG);
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      expect(started.freshStartReason).toMatch(new RegExp(`run ${cut!.id}: .*retention`));
      expect(started.runs.every((run) => run.resumedFrom === undefined)).toBe(true);
      // A new evaluation, started on purpose and said so: every case is executed, none of the purged run's skipped blind.
      expect(await started.done).toMatchObject({ kind: 'completed', costUsd: 4 * CASE_COST_USD });
      expect(executor.executed.sort()).toEqual(['r0', 'r1', 'r2', 's0']);
      expect(evals.findRunById(cut!.id)).not.toHaveProperty('resumedAs');
      // Why it started afresh is read back, after it ended, from the routes that show its runs.
      const { app } = await serverWith(new HoldingGrader(0));
      const reason = started.freshStartReason;
      for (const run of started.runs) {
        const read = await app.inject({ method: 'GET', url: `/api/eval-runs/${run.id}` });
        expect(read.json()).toMatchObject({ id: run.id, status: 'passed', freshStartReason: reason });
      }
      const listed = (await app.inject({ method: 'GET', url: `/api/eval-runs?releaseId=${releaseId}` })).json() as Array<{ id: string; freshStartReason?: string }>;
      const startedIds = new Set(started.runs.map((run) => run.id));
      expect(listed.filter((run) => startedIds.has(run.id)).map((run) => run.freshStartReason)).toEqual(started.runs.map(() => reason));
      // The interrupted evaluation it replaced started normally, so it gives no reason.
      expect(listed.find((run) => run.id === cut!.id)).not.toHaveProperty('freshStartReason');
      const page = (await app.inject({ method: 'GET', url: '/api/eval-runs' })).json() as { items: Array<{ id: string; freshStartReason?: string }> };
      expect(page.items.find((run) => run.id === started.runs[0]!.id)?.freshStartReason).toBe(reason);
      await app.close();
      // Nor could a server that read its results before they went continue it.
      const staleBefore = new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString();
      expect(evals.resumeReleaseRuns({ releaseId, runIds: [cut!.id], startedBy: null, staleBefore }, ORG)).toBeNull();
    });

    it('covers the dataset as it is now: cases added since are scored, a case deleted since is no longer owed', async () => {
      const [cut, done] = recordEvaluation();
      const [r0, r1, r2] = datasets.findCases(datasetId);
      evals.addResult({ runId: cut!.id, caseId: r0!.id, seq: r0!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
      evals.endRuns([cut!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
      evals.updateRun(done!.id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 });
      datasets.deleteCaseInOrg(r1!.id, datasetId, ORG);
      const r3 = datasets.addCaseInOrg(datasetId, ORG, { inputs: JSON.stringify({ review: 'r3' }), expected: '"complaint"' })!;
      const r4 = datasets.addCaseInOrg(datasetId, ORG, { inputs: JSON.stringify({ review: 'r4' }), expected: '"complaint"' })!;

      // Its server stops while r4 runs, so the continuation is cut short in turn.
      const first = new BackgroundEvalRuns();
      const stalling = new CostedExecutor(new Set(['r4']));
      const resumed = await runnerOn(first, stalling).start(releaseId, ORG);
      if (resumed.kind !== 'started') throw new Error('evaluation did not resume');
      expect(resumed).not.toHaveProperty('freshStartReason');
      expect(resumed.runs).toEqual([expect.objectContaining({ resumedFrom: cut!.id, total: 4 })]);
      expect(evals.findRunById(resumed.runs[0]!.id)).not.toHaveProperty('freshStartReason');
      const continuation = resumed.runs[0]!;
      expect(evals.plannedCaseIds(continuation.id)).toEqual([r0!.id, r2!.id, r3.id, r4.id]);
      await until(() => stalling.executed.includes('r4'));
      await first.stop();
      expect(await resumed.done).toMatchObject({ kind: 'stopped' });
      expect(stalling.executed).toEqual(['r2', 'r3', 'r4']);

      const executor = new CostedExecutor();
      const again = await runnerOn(new BackgroundEvalRuns(), executor).start(releaseId, ORG);
      if (again.kind !== 'started') throw new Error('evaluation did not resume');
      expect(again.runs.map((run) => run.resumedFrom)).toEqual([continuation.id]);
      expect(await again.done).toMatchObject({ kind: 'completed', costUsd: CASE_COST_USD });
      expect(executor.executed).toEqual(['r4']);
      // Each case of the dataset as it is now has one result, and the run is tallied over exactly those.
      const current = currentRunOf(datasetId)!;
      expect(current).toMatchObject({ status: 'passed', passed: 4, failed: 0, total: 4 });
      expect(evals.findResultsByRunId(current.id).map((result) => result.caseId)).toEqual([r0!.id, r2!.id, r3.id, r4.id]);
    });

    it('starts again, saying why, when a dataset its finished run scored gained a case, rather than leaving that case unscored', async () => {
      const [cut, done] = recordEvaluation();
      const [r0] = datasets.findCases(datasetId);
      evals.addResult({ runId: cut!.id, caseId: r0!.id, seq: r0!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
      evals.endRuns([cut!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
      evals.updateRun(done!.id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 });
      const s1 = datasets.addCaseInOrg(secondDatasetId, ORG, { inputs: JSON.stringify({ review: 's1' }), expected: '"complaint"' })!;

      const executor = new CostedExecutor();
      const started = await runnerOn(new BackgroundEvalRuns(), executor).start(releaseId, ORG);
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      expect(started.freshStartReason).toMatch(new RegExp(`dataset ${secondDatasetId} .*finished run ${done!.id}.*${s1.id}`));
      expect(started.runs.every((run) => run.resumedFrom === undefined)).toBe(true);
      expect(await started.done).toMatchObject({ kind: 'completed' });
      expect(executor.executed).toContain('s1');
    });

    it('starts again, saying retention deleted them, when its finished run recorded no plan and lost its results', async () => {
      const [cut, done] = recordEvaluation();
      const [r0] = datasets.findCases(datasetId);
      const [s0] = datasets.findCases(secondDatasetId);
      evals.addResult({ runId: cut!.id, caseId: r0!.id, seq: r0!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
      evals.endRuns([cut!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
      evals.addResult({ runId: done!.id, caseId: s0!.id, seq: s0!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
      evals.updateRun(done!.id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 });
      // It finished before runs recorded their plan, so only its results said which cases it covered.
      db.prepare('UPDATE eval_runs SET planned_case_ids = NULL WHERE id = ?').run(done!.id);
      sweepResultsOf('eval_runs', done!.id);

      const started = await runnerOn(new BackgroundEvalRuns(), new CostedExecutor()).start(releaseId, ORG);
      if (started.kind !== 'started') throw new Error('evaluation did not start');
      expect(started.freshStartReason).toMatch(new RegExp(`finished run ${done!.id} .*recorded no plan.*retention`));
      expect(started.freshStartReason).not.toMatch(/did not score/);
      expect(started.runs.every((run) => run.resumedFrom === undefined)).toBe(true);
      await started.done;
    });

    describe('when another request changes it between the read and the claim', () => {
      const staleBefore = () => new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString();

      /** The shared eval runs, with `race` acting once just before the first claim to continue, as another server would. */
      const racing = (race: () => void): ReleaseEvaluationResumeStore => {
        let raced = false;
        return {
          latestReleaseEvaluationInOrg: (id, org) => evals.latestReleaseEvaluationInOrg(id, org),
          plannedCaseIds: (id) => evals.plannedCaseIds(id),
          findResultsByRunId: (id) => evals.findResultsByRunId(id),
          resumeReleaseRuns: (data, org) => {
            if (!raced) { raced = true; race(); }
            return evals.resumeReleaseRuns(data, org);
          },
        };
      };

      /** An evaluation of both datasets whose first dataset's run was cut short after r0; the second's finished. */
      const cutShort = () => {
        const [cut, done] = recordEvaluation();
        const [r0] = datasets.findCases(datasetId);
        evals.addResult({ runId: cut!.id, caseId: r0!.id, seq: r0!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
        evals.endRuns([cut!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
        evals.updateRun(done!.id, { status: 'passed', score: 1, passed: 1, failed: 0, total: 1 });
        return { cut: cut!, done: done! };
      };

      it('answers that it already ended, running and charging nothing, when another server continued it to its end', async () => {
        const { cut, done } = cutShort();
        let winner = '';
        const executor = new CostedExecutor();
        const started = await runnerOn(new BackgroundEvalRuns(), executor, racing(() => {
          const [continuation] = evals.resumeReleaseRuns({ releaseId, runIds: [cut.id], startedBy: 'u-winner', staleBefore: staleBefore() }, ORG)!;
          winner = continuation!.id;
          evals.updateRun(winner, { status: 'passed', score: 1, passed: 3, failed: 0, total: 3 });
        })).start(releaseId, ORG);

        expect(started).toEqual({ kind: 'already_ended', runs: expect.arrayContaining([
          expect.objectContaining({ id: winner, status: 'passed', resumedFrom: cut.id }),
          expect.objectContaining({ id: done.id, status: 'passed' }),
        ]) });
        expect(started.kind === 'already_ended' && started.runs).toHaveLength(2);
        expect(executor.executed).toEqual([]);
        expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG)).toHaveLength(3);
      });

      it('answers that it is already running while the other server still works on it', async () => {
        const { cut } = cutShort();
        const started = await runnerOn(new BackgroundEvalRuns(), new CostedExecutor(), racing(() => {
          evals.resumeReleaseRuns({ releaseId, runIds: [cut.id], startedBy: 'u-winner', staleBefore: staleBefore() }, ORG);
        })).start(releaseId, ORG);
        expect(started).toEqual({ kind: 'already_running' });
      });

      it('continues the other server\'s continuation when that was cut short in turn', async () => {
        const { cut } = cutShort();
        const [, r1] = datasets.findCases(datasetId);
        let winner = '';
        const executor = new CostedExecutor();
        const started = await runnerOn(new BackgroundEvalRuns(), executor, racing(() => {
          const [continuation] = evals.resumeReleaseRuns({ releaseId, runIds: [cut.id], startedBy: 'u-winner', staleBefore: staleBefore() }, ORG)!;
          winner = continuation!.id;
          evals.addResult({ runId: winner, caseId: r1!.id, seq: r1!.seq, passed: true, actual: '"complaint"', error: '', latencyMs: 1 });
          evals.endRuns([winner], 'interrupted', EVAL_RUN_STOPPED_ERROR);
        })).start(releaseId, ORG);
        if (started.kind !== 'started') throw new Error('evaluation did not resume');
        expect(started.runs.map((run) => run.resumedFrom)).toEqual([winner]);
        expect(await started.done).toMatchObject({ kind: 'completed', costUsd: CASE_COST_USD });
        expect(executor.executed).toEqual(['r2']);
        expect(currentRunOf(datasetId)).toMatchObject({ status: 'passed', passed: 3, total: 3 });
      });

      it('starts again, saying why, when the retention sweep purges what it scored', async () => {
        const { cut } = cutShort();
        const executor = new CostedExecutor();
        const started = await runnerOn(new BackgroundEvalRuns(), executor, racing(() => sweepResultsOf('eval_runs', cut.id))).start(releaseId, ORG);
        if (started.kind !== 'started') throw new Error(`evaluation did not start: ${started.kind}`);
        expect(started.freshStartReason).toMatch(new RegExp(`run ${cut.id}: .*retention`));
        expect(started.runs.every((run) => run.resumedFrom === undefined)).toBe(true);
        expect(await started.done).toMatchObject({ kind: 'completed', costUsd: 4 * CASE_COST_USD });
        expect(executor.executed.sort()).toEqual(['r0', 'r1', 'r2', 's0']);
      });
    });

    it('is continued by one server only', () => {
      const runs = evals.startReleaseRuns({ releaseId, datasetIds: [datasetId], scorer: 'deterministic', startedBy: null, staleBefore: new Date().toISOString() }, ORG)!;
      evals.endRuns([runs[0]!.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
      const staleBefore = new Date(Date.now() - EVAL_RUN_STALE_AFTER_MS).toISOString();
      const data = { releaseId, runIds: [runs[0]!.id], startedBy: null, staleBefore };
      expect(evals.resumeReleaseRuns(data, 'org-2')).toBeNull();
      expect(evals.resumeReleaseRuns(data, ORG)).toHaveLength(1);
      expect(evals.resumeReleaseRuns(data, ORG)).toBeNull();
      expect(evals.findRunsByReleaseIdInOrg(releaseId, ORG)).toHaveLength(2);
    });
  });
});

describe('the remainder of an interrupted eval run', () => {
  const cases = ['a', 'b', 'c'].map((id, seq) => ({ id, seq }) as unknown as DatasetCase);
  const plan = ['a', 'b', 'c'];

  it('is the planned cases after the ones scored, counting the ones that passed', () => {
    expect(remainderOf(plan, [{ caseId: 'a', passed: true }, { caseId: 'b', passed: false }], cases))
      .toEqual({ kind: 'continuable', remainder: { cases: [cases[2]], passed: 1, total: 3 } });
  });

  it('counts a scored case deleted since', () => {
    expect(remainderOf(plan, [{ caseId: null, passed: true }], cases.slice(1)))
      .toEqual({ kind: 'continuable', remainder: { cases: [cases[1], cases[2]], passed: 1, total: 3 } });
  });

  it.each([
    ['no plan', null, [], /before the cases it planned/],
    ['results out of plan order', plan, [{ caseId: 'b', passed: true }], /do not follow/],
    ['a case scored twice', plan, [{ caseId: 'a', passed: true }, { caseId: 'a', passed: true }], /do not follow/],
    ['more results than planned', ['a'], [{ caseId: 'a', passed: true }, { caseId: null, passed: true }], /do not follow/],
  ])('cannot be found with %s', (_name, planned: string[] | null, scored: Array<{ caseId: string | null; passed: boolean }>, reason: RegExp) => {
    expect(remainderOf(planned, scored, cases)).toEqual({ kind: 'unavailable', reason: expect.stringMatching(reason) });
  });

  it('cannot be found when a case left was deleted', () => {
    expect(remainderOf(plan, [], cases.slice(0, 2))).toEqual({ kind: 'unavailable', reason: 'case c the run had not scored was deleted from the dataset' });
  });

  it('covering the dataset as it is now, is every case not scored: added ones included, deleted ones dropped', () => {
    const now = [cases[0]!, cases[2]!, { id: 'd', seq: 3 } as unknown as DatasetCase];
    expect(currentRemainderOf(plan, [{ caseId: 'a', passed: true }], now)).toEqual({
      kind: 'continuable', remainder: { cases: [now[1], now[2]], passed: 1, total: 3, plannedCaseIds: ['a', 'c', 'd'] },
    });
  });

  it('covering the dataset as it is now, still counts a scored case deleted since', () => {
    expect(currentRemainderOf(plan, [{ caseId: null, passed: false }], cases.slice(1))).toEqual({
      kind: 'continuable', remainder: { cases: [cases[1], cases[2]], passed: 0, total: 3, plannedCaseIds: ['a', 'b', 'c'] },
    });
  });

  it.each([
    ['no plan', null, [], /before the cases it planned/],
    ['results out of plan order', plan, [{ caseId: 'b', passed: true }], /do not follow/],
  ])('covering the dataset as it is now, cannot be found with %s', (_name, planned: string[] | null, scored: Array<{ caseId: string | null; passed: boolean }>, reason: RegExp) => {
    expect(currentRemainderOf(planned, scored, cases)).toEqual({ kind: 'unavailable', reason: expect.stringMatching(reason) });
  });

  it('is tallied with what the continuation scored over every planned case', () => {
    expect(continuedTally({ passed: 1, total: 3 }, { passed: 2 })).toEqual({ score: 1, passed: 3, failed: 0, total: 3, status: 'passed' });
    expect(continuedTally({ passed: 0, total: 3 }, { passed: 2 })).toMatchObject({ failed: 1, status: 'failed' });
  });
});
