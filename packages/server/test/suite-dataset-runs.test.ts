import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory, type EvalRun, type EvalRunListItem, type Manifest, type OrgRole } from '@promptsheon/shared';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import { ManifestGraphExecutor, NO_NODES_ERROR, type ExecuteOptions, type ExecutionTrace } from '../src/agents/executor/executor.js';
import { BackgroundEvalRuns } from '../src/application/background-eval-runs.js';
import { EvalSuiteService } from '../src/application/eval-suite-service.js';
import { assessEvaluationHistory } from '../src/application/release-evaluation.js';
import { ReleaseEvaluationRunner } from '../src/application/release-evaluation-runner.js';
import { currentReleaseOf, SuiteEvaluationService, suiteGraderFactory } from '../src/application/suite-evaluation.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalRepo } from '../src/repos/eval.js';
import { EvalSuiteRepo, HumanReviewRepo } from '../src/repos/eval-suite.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { registerEvalRoutes } from '../src/routes/eval.js';
import { registerEvalSuiteRoutes } from '../src/routes/eval-suite.js';
import { seedCapability } from './application/release-fixtures.js';
import { buildTestConfig } from './helpers/config.js';
import { SseHub } from '../src/sse/hub.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));
const ORG = 'org-1';
const OTHER_ORG = 'org-2';

/** Resolves once `condition` holds, checking every few milliseconds. */
async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((settle) => setTimeout(settle, 5));
  }
}

/**
 * Stands in for the manifest executor at its boundary (no model is called):
 * answers each case with what `answers` maps its `review` input to, fails a
 * case it has no answer for, and, while `stalled`, holds every execution
 * until its signal aborts.
 */
class ScriptedExecutor {
  readonly executed: Array<{ hash: string; review: string; environment: string }> = [];
  readonly aborted: string[] = [];

  constructor(private readonly answers: Readonly<Record<string, string>>, private readonly stalled = false) {}

  async execute(manifestHash: string, _manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace> {
    const review = String(options.inputs['review']);
    this.executed.push({ hash: manifestHash, review, environment: options.environment ?? '' });
    if (this.stalled) {
      await new Promise<void>((settle) => options.signal?.addEventListener('abort', () => settle(), { once: true }));
      this.aborted.push(review);
      throw new Error('aborted');
    }
    const answer = this.answers[review];
    if (answer === undefined) return { status: 'failed', error: 'no model is reachable', totalCost: 0, nodeResults: {} } as unknown as ExecutionTrace;
    return { status: 'completed', totalCost: 0, nodeResults: { leaf: { output: answer, toolCalls: [] } } } as unknown as ExecutionTrace;
  }
}

describe('suites run datasets through the agent', () => {
  let db: Database.Database;
  let suites: EvalSuiteRepo;
  let evals: EvalRepo;
  let datasets: DatasetRepo;
  let releases: ReleaseRepo;
  let suiteId: string;
  let datasetId: string;
  let sealedId: string;
  let releaseId: string;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    suites = new EvalSuiteRepo(db);
    evals = new EvalRepo(db);
    datasets = new DatasetRepo(db);
    releases = new ReleaseRepo(db);
    datasetId = seedCapability(db, ORG, 'cap-1').datasetId;
    datasets.addCaseInOrg(datasetId, ORG, { inputs: JSON.stringify({ review: 'late' }), expected: 'complaint' });
    datasets.addCaseInOrg(datasetId, ORG, { inputs: JSON.stringify({ review: 'thanks' }), expected: 'praise' });
    sealedId = datasets.createInOrg({ capabilityId: 'cap-1', name: 'held-out', sealed: true }, ORG)!.id;
    datasets.addCaseInOrg(sealedId, ORG, { inputs: JSON.stringify({ review: 'broken' }), expected: 'complaint' });
    releaseId = releases.create({
      capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(buildLeafManifest()), environment: 'staging',
    }).id;
    suiteId = suites.createInOrg({
      capabilityId: 'cap-1', repositoryId: null, name: 'Tags', description: null, passThreshold: 0.9, borderlineBand: 0.05, createdBy: 'api',
      initialGraders: [{ name: 'tag', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: '^(complaint|praise)$', field: 'output' } }],
      notes: null,
    }, ORG)!.suite.id;
    seedCapability(db, OTHER_ORG, 'cap-other');
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    db.close();
  });

  /** The production wiring over the real stores; requests act as the member named by the x-user and x-role headers. */
  async function build(executor: Pick<ManifestGraphExecutor, 'execute'>, background = new BackgroundEvalRuns()): Promise<FastifyInstance> {
    const runner = new ReleaseEvaluationRunner({
      findReleaseInOrg: (id, org) => releases.findByIdInOrg(id, org),
      findDatasetsForCapabilityInOrg: (capabilityId, org) => datasets.findByCapabilityIdInOrg(capabilityId, org),
      findCases: (id) => datasets.findCases(id),
      startReleaseRuns: (data, org) => evals.startReleaseRuns(data, org),
      updateRun: (id, data) => evals.updateRun(id, data),
      addResult: (data) => evals.addResult(data),
      endRuns: (ids, status, error) => evals.endRuns(ids, status, error),
      heartbeatRuns: (ids) => evals.heartbeatRuns(ids),
      anyRunRunning: (ids) => evals.anyRunRunning(ids),
    }, () => new EvaluationAgent(buildTestConfig()), executor, background, evals, undefined, evals);
    const graders = suiteGraderFactory();
    const instance = Fastify();
    instance.addHook('preHandler', (request, _reply, done) => {
      const role = (request.headers['x-role'] as OrgRole | undefined) ?? 'editor';
      const org = (request.headers['x-org'] as string | undefined) ?? ORG;
      request.orgContext = testOrgContext(org, role, (request.headers['x-user'] as string | undefined) ?? 'u-editor');
      done();
    });
    registerEvalSuiteRoutes(instance, {
      suiteRepo: suites,
      humanReviewRepo: new HumanReviewRepo(db),
      datasets,
      suiteExecution: new EvalSuiteService(suites, graders, new HumanReviewRepo(db), suites, undefined, background),
      suiteEvaluations: new SuiteEvaluationService({ suites, releases, runner, graders }),
    });
    registerEvalRoutes(instance, evals, new EvaluationAgent(buildTestConfig()), { allowedHosts: [], allowPrivateNetworks: true }, datasets, undefined, background);
    await instance.ready();
    app = instance;
    return instance;
  }

  const setDatasets = (instance: FastifyInstance, ids: string[], headers: Record<string, string> = {}) =>
    instance.inject({ method: 'PUT', url: `/api/eval-suites/${suiteId}/datasets`, headers, payload: { datasetIds: ids } });
  const evaluate = (instance: FastifyInstance, headers: Record<string, string> = {}, payload: Record<string, unknown> = {}) =>
    instance.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/evaluate`, headers, payload });
  const runsOfSuite = () => evals.listForSuiteInOrg(suiteId, ORG);

  it('runs the current release on each case of the suite\'s datasets and grades with the suite, as ordinary eval runs', async () => {
    // The agent answers the first case as the suite expects and the second not.
    const executor = new ScriptedExecutor({ late: 'complaint', thanks: 'thank you' });
    const instance = await build(executor);
    expect((await setDatasets(instance, [datasetId])).statusCode).toBe(200);

    const started = await evaluate(instance);
    expect(started.statusCode).toBe(202);
    const body = started.json() as { suiteId: string; release: { id: string; capabilityVersion: number; environment: string }; runs: EvalRun[] };
    expect(body.release).toMatchObject({ id: releaseId, capabilityVersion: 1, environment: 'staging' });
    expect(body.runs).toEqual([expect.objectContaining({ datasetId, releaseId, source: 'suite', suiteId, scorer: 'suite v1', status: 'running', total: 2 })]);
    await until(() => runsOfSuite().every((run) => run.status !== 'running'));

    const [run] = runsOfSuite();
    expect(run).toMatchObject({ source: 'suite', suiteName: 'Tags', datasetName: 'D', passed: 1, failed: 1, total: 2, status: 'failed', score: 0.5 });
    expect(executor.executed.map(({ review, environment }) => `${review}@${environment}`)).toEqual(['late@staging', 'thanks@staging']);
    const results = (await instance.inject({ method: 'GET', url: `/api/eval-runs/${run!.id}/results` })).json() as Array<{ passed: boolean; actual: string; error: string }>;
    expect(results.map(({ passed, actual }) => ({ passed, actual }))).toEqual([{ passed: true, actual: 'complaint' }, { passed: false, actual: 'thank you' }]);
    expect(results[1]!.error).toMatch(/tag: pattern not found/);

    // It is in the organization's eval list, and the release's, but never counts towards the release gate.
    const listed = (await instance.inject({ method: 'GET', url: '/api/eval-runs' })).json() as { items: EvalRunListItem[] };
    expect(listed.items.map((item) => item.id)).toEqual([run!.id]);
    expect(((await instance.inject({ method: 'GET', url: `/api/eval-runs?suiteId=${suiteId}` })).json() as EvalRunListItem[]).map((item) => item.id)).toEqual([run!.id]);
    expect(assessEvaluationHistory(evals.findRunsByReleaseIdInOrg(releaseId, ORG)).verdict).toBe('none');
  });

  it('passes a run whose every case the suite passes, and records a case the agent could not answer as an error', async () => {
    const instance = await build(new ScriptedExecutor({ late: 'complaint', thanks: 'praise' }));
    await setDatasets(instance, [datasetId]);
    expect((await evaluate(instance)).statusCode).toBe(202);
    await until(() => runsOfSuite().every((run) => run.status !== 'running'));
    expect(runsOfSuite()[0]).toMatchObject({ status: 'passed', score: 1, passed: 2, failed: 0 });

    // No answer for "thanks": the execution failed, so that case is an error and the run fails.
    await app?.close();
    const again = await build(new ScriptedExecutor({ late: 'complaint' }));
    expect((await evaluate(again)).statusCode).toBe(202);
    await until(() => runsOfSuite().every((run) => run.status !== 'running'));
    const newest = runsOfSuite()[0]!;
    expect(newest).toMatchObject({ status: 'failed', passed: 1, failed: 1 });
    const results = evals.findResultsByRunId(newest.id);
    expect(results[1]).toMatchObject({ passed: false, error: expect.stringMatching(/^evaluation error: no model is reachable/) });
  });

  it('records a case the real executor ran nothing for as an error that says so, never as an empty answer', async () => {
    // The release's manifest has no nodes: the executor runs no model for it and must not report it completed.
    const instance = await build(new ManifestGraphExecutor({ config: buildTestConfig(), hub: new SseHub() }));
    await setDatasets(instance, [datasetId]);
    expect((await evaluate(instance)).statusCode).toBe(202);
    await until(() => runsOfSuite().every((run) => run.status !== 'running'));

    const [run] = runsOfSuite();
    expect(run).toMatchObject({ passed: 0, failed: 2, total: 2, status: 'failed', score: 0 });
    const results = (await instance.inject({ method: 'GET', url: `/api/eval-runs/${run!.id}/results` })).json() as Array<{ passed: boolean; actual: string; error: string }>;
    expect(results).toEqual([
      expect.objectContaining({ passed: false, actual: '', error: `evaluation error: ${NO_NODES_ERROR}` }),
      expect.objectContaining({ passed: false, actual: '', error: `evaluation error: ${NO_NODES_ERROR}` }),
    ]);
  });

  it('still grades pasted outputs as a second mode', async () => {
    const instance = await build(new ScriptedExecutor({}));
    const response = await instance.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/run`, payload: { trials: [{ caseId: 'c1', output: 'praise' }] } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ suiteId, passed: true, rawScore: 1 });
    expect(runsOfSuite()).toEqual([]);
  });

  it('names the suite\'s datasets and the release it would run, withholding a sealed dataset\'s case count from members', async () => {
    const instance = await build(new ScriptedExecutor({}));
    expect((await setDatasets(instance, [datasetId, sealedId], { 'x-role': 'admin' })).statusCode).toBe(200);
    const asEditor = (await instance.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}` })).json() as Record<string, unknown>;
    expect(asEditor['datasets']).toEqual([
      { id: datasetId, name: 'D', sealed: false, caseCount: 2 },
      { id: sealedId, name: 'held-out', sealed: true, caseCount: null },
    ]);
    expect(asEditor['release']).toEqual({ id: releaseId, capabilityVersion: 1, environment: 'staging', status: 'draft' });
    const asAdmin = (await instance.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}`, headers: { 'x-role': 'admin' } })).json() as { datasets: Array<{ caseCount: number | null }> };
    expect(asAdmin.datasets.map((dataset) => dataset.caseCount)).toEqual([2, 1]);
  });

  it('keeps sealed datasets for admins: only they add or remove one, run it, or read its results', async () => {
    const executor = new ScriptedExecutor({ late: 'complaint', thanks: 'praise', broken: 'complaint' });
    const instance = await build(executor);
    expect((await setDatasets(instance, [datasetId, sealedId])).statusCode).toBe(403);
    expect((await setDatasets(instance, [datasetId, sealedId], { 'x-role': 'admin' })).statusCode).toBe(200);
    expect((await setDatasets(instance, [datasetId])).json()).toMatchObject({ error: { code: 'DATASET_SEALED' } });

    const refused = await evaluate(instance);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: { code: 'DATASET_SEALED', message: 'dataset held-out is sealed: only admins may run it' } });
    expect(executor.executed).toEqual([]);
    expect(runsOfSuite()).toEqual([]);

    expect((await evaluate(instance, { 'x-role': 'admin', 'x-user': 'u-admin' })).statusCode).toBe(202);
    await until(() => runsOfSuite().length === 2 && runsOfSuite().every((run) => run.status !== 'running'));
    const sealedRun = runsOfSuite().find((run) => run.datasetId === sealedId)!;
    expect(sealedRun).toMatchObject({ datasetSealed: true, status: 'passed' });
    // Members follow the run's score but not its per-case results.
    expect((await instance.inject({ method: 'GET', url: `/api/eval-runs/${sealedRun.id}` })).statusCode).toBe(200);
    expect((await instance.inject({ method: 'GET', url: `/api/eval-runs/${sealedRun.id}/results` })).statusCode).toBe(403);
    expect((await instance.inject({ method: 'GET', url: `/api/eval-runs/${sealedRun.id}/results`, headers: { 'x-role': 'admin' } })).statusCode).toBe(200);
  });

  it('answers 404 for another organization\'s suite, dataset or runs', async () => {
    const instance = await build(new ScriptedExecutor({ late: 'complaint', thanks: 'praise' }));
    const otherOrg = { 'x-org': OTHER_ORG, 'x-role': 'admin' };
    expect((await setDatasets(instance, [datasetId], otherOrg)).statusCode).toBe(404);
    expect((await evaluate(instance, otherOrg)).statusCode).toBe(404);
    expect((await instance.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}`, headers: otherOrg })).statusCode).toBe(404);
    // A dataset of another organization, or of another capability, is never run by this suite.
    expect((await setDatasets(instance, ['ds-cap-other'])).statusCode).toBe(404);
    db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap-2', 'proj-${ORG}', 'C2', '', '2026-01-01', '2026-01-01')`).run();
    const sibling = datasets.createInOrg({ capabilityId: 'cap-2', name: 'sibling' }, ORG)!;
    expect((await setDatasets(instance, [sibling.id])).json()).toMatchObject({ error: { code: 'DATASET_MISMATCH' } });

    await setDatasets(instance, [datasetId]);
    expect((await evaluate(instance)).statusCode).toBe(202);
    await until(() => runsOfSuite().every((run) => run.status !== 'running'));
    const runId = runsOfSuite()[0]!.id;
    expect((await instance.inject({ method: 'GET', url: `/api/eval-runs/${runId}`, headers: otherOrg })).statusCode).toBe(404);
    expect((await instance.inject({ method: 'GET', url: `/api/eval-runs/${runId}/results`, headers: otherOrg })).statusCode).toBe(404);
    expect((await instance.inject({ method: 'POST', url: `/api/eval-runs/${runId}/cancel`, headers: otherOrg })).statusCode).toBe(404);
  });

  it('cancels every dataset of a running suite run from any of its runs, stopping the execution in flight', async () => {
    const executor = new ScriptedExecutor({}, true);
    const instance = await build(executor);
    await setDatasets(instance, [datasetId, sealedId], { 'x-role': 'admin' });
    expect((await evaluate(instance, { 'x-role': 'admin', 'x-user': 'u-admin' })).statusCode).toBe(202);
    await until(() => executor.executed.length === 1);
    // A second start while it runs is refused.
    expect((await evaluate(instance, { 'x-role': 'admin' })).json()).toMatchObject({ error: { code: 'EVALUATION_RUNNING' } });

    const [first] = runsOfSuite().filter((run) => run.datasetId === datasetId);
    // Only the member who started it, or an admin, may cancel it.
    expect((await instance.inject({ method: 'POST', url: `/api/eval-runs/${first!.id}/cancel` })).statusCode).toBe(403);
    const cancelled = await instance.inject({ method: 'POST', url: `/api/eval-runs/${first!.id}/cancel`, headers: { 'x-role': 'admin', 'x-user': 'u-admin' } });
    expect(cancelled.statusCode).toBe(200);
    expect(runsOfSuite().map((run) => run.status)).toEqual(['cancelled', 'cancelled']);
    await until(() => executor.aborted.length === 1);
    // The second dataset never ran.
    expect(executor.executed).toHaveLength(1);

    // A suite run is started again rather than resumed.
    const resumed = await instance.inject({ method: 'POST', url: `/api/eval-runs/${first!.id}/resume`, payload: { getActualUrl: 'http://127.0.0.1:1/x' } });
    expect(resumed.json()).toMatchObject({ error: { code: 'EVAL_RUN_NOT_EXTERNAL' } });
  });

  it('refuses to run with no datasets, no release, an empty dataset, a release of another capability, or for a viewer', async () => {
    const instance = await build(new ScriptedExecutor({}));
    expect((await evaluate(instance)).json()).toMatchObject({ error: { code: 'NO_DATASETS' } });
    const empty = datasets.createInOrg({ capabilityId: 'cap-1', name: 'empty' }, ORG)!;
    await setDatasets(instance, [empty.id]);
    expect((await evaluate(instance)).json()).toMatchObject({ error: { code: 'EVALUATION_MISCONFIGURED' } });
    await setDatasets(instance, [datasetId]);
    expect((await evaluate(instance, { 'x-role': 'viewer' })).statusCode).toBe(403);
    const foreign = releases.create({ capabilityId: 'cap-other', capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'dev' });
    expect((await evaluate(instance, {}, { releaseId: foreign.id })).statusCode).toBe(404);
    db.prepare(`UPDATE releases SET status = 'rolled_back' WHERE id = ?`).run(releaseId);
    expect((await evaluate(instance)).json()).toMatchObject({ error: { code: 'NO_RELEASE' } });
    expect(runsOfSuite()).toEqual([]);
  });
});

describe('currentReleaseOf', () => {
  const release = (id: string, capabilityVersion: number, status: string, createdAt: string) =>
    ({ id, capabilityVersion, status, createdAt }) as Parameters<typeof currentReleaseOf>[0][number];

  it('is the newest version that still stands', () => {
    expect(currentReleaseOf([
      release('v1', 1, 'active', '2026-01-01'),
      release('v3', 3, 'rolled_back', '2026-01-03'),
      release('v2-old', 2, 'superseded', '2026-01-02'),
      release('v2', 2, 'draft', '2026-01-04'),
    ])?.id).toBe('v2');
    expect(currentReleaseOf([release('v1', 1, 'rejected', '2026-01-01')])).toBeNull();
  });
});
