import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory, type Manifest, type OrgRole } from '@promptsheon/shared';
import { GraderRunner } from '../src/agents/evaluation/grader-runner.js';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/executor.js';
import { EvalSuiteService } from '../src/application/eval-suite-service.js';
import { MutationEvaluationService } from '../src/application/mutation-evaluation-service.js';
import { MAX_EXECUTED_CASES, SuiteSubjectRunner, type SuiteSubjectStore } from '../src/application/suite-subject-runner.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalSuiteRepo, HumanReviewRepo } from '../src/repos/eval-suite.js';
import { MutationProposalRepo } from '../src/repos/mutation-proposal.js';
import { registerEvalSuiteRoutes } from '../src/routes/eval-suite.js';
import { seedCapability } from './application/release-fixtures.js';
import { testOrgContext } from './helpers/org-context.js';
import { buildLeafManifest } from './helpers/manifest.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));

/** A manifest of `capabilityId` whose agent answers every case with `answer`. */
const agent = (capabilityId: string, answer: string): Manifest =>
  buildLeafManifest({ metadata: { capabilityId, answer } });

/**
 * Stands in for the manifest executor at its boundary: the agent's answer is
 * read off its manifest, so the test controls what each side produces
 * without a model call.
 */
class RecordingExecutor {
  readonly executed: string[] = [];
  async execute(manifestHash: string, manifest: Manifest, _options: ExecuteOptions): Promise<ExecutionTrace> {
    this.executed.push(manifestHash);
    const answer = String(manifest.metadata['answer']);
    return { status: 'completed', nodeResults: { leaf: { output: answer, toolCalls: [] } } } as unknown as ExecutionTrace;
  }
}

describe('suite runs that execute one side of a mutation proposal', () => {
  let db: Database.Database;
  let suites: EvalSuiteRepo;
  let proposals: MutationProposalRepo;
  let datasets: DatasetRepo;
  let executor: RecordingExecutor;
  let runner: SuiteSubjectRunner;
  let manifests: Map<string, Manifest>;
  let suiteId: string;
  let datasetId: string;
  let proposalId: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    suites = new EvalSuiteRepo(db);
    proposals = new MutationProposalRepo(db);
    datasets = new DatasetRepo(db);
    datasetId = seedCapability(db, 'org-1', 'cap-1').datasetId;
    seedCapability(db, 'org-2', 'cap-2');
    for (let i = 0; i < 3; i++) datasets.addCaseInOrg(datasetId, 'org-1', { inputs: JSON.stringify({ review: `r${i}` }), expected: '"complaint"' });
    suiteId = suites.createInOrg({
      capabilityId: 'cap-1', repositoryId: null, name: 'Tags', description: null, passThreshold: 0.9, borderlineBand: 0.05, createdBy: 'api',
      initialGraders: [{ name: 'tag', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: '^complaint$', field: 'output' } }],
      notes: null,
    }, 'org-1')!.suite.id;
    manifests = new Map([
      ['cand-hash', agent('cap-1', 'complaint')],
      ['src-hash', agent('cap-1', 'complaint, and here is a reply')],
      ['foreign-hash', agent('cap-2', 'complaint')],
    ]);
    proposalId = proposals.create({
      organizationId: 'org-1', sourceHash: 'src-hash', candidateHash: 'cand-hash', mutationKind: 'prompt', changes: {},
      rationale: 'r', expectedOutcome: 'e', authorType: 'system', authorId: 'evolver', risk: 'low', confidence: 0.5,
    }).id;
    executor = new RecordingExecutor();
    const store: SuiteSubjectStore = {
      findProposalInOrg: (id, org) => proposals.findInOrg(id, org),
      findSuiteInOrg: (id, org) => suites.findByIdInOrg(id, org),
      findDatasetInOrg: (id, org) => datasets.findByIdInOrg(id, org),
      findCasesInOrg: (id, org) => datasets.findCasesInOrg(id, org),
      resolveManifest: async (hash) => manifests.get(hash) ?? null,
    };
    const humanReview = new HumanReviewRepo(db);
    runner = new SuiteSubjectRunner(store, executor, new EvalSuiteService(suites, { create: (specs) => new GraderRunner(specs) }, humanReview, suites));
  });

  afterEach(() => db.close());

  const execute = (subject: 'candidate' | 'source', overrides: { datasetId?: string; proposalId?: string } = {}) =>
    runner.run({ suiteId, proposalId: overrides.proposalId ?? proposalId, subject, datasetId: overrides.datasetId ?? datasetId }, 'org-1');

  it('executes each side on every case, records what it ran, and lets only those runs stand as evidence', async () => {
    const candidate = await execute('candidate');
    const source = await execute('source');
    if (candidate.kind !== 'success' || source.kind !== 'success') throw new Error('runs did not complete');
    expect(candidate.value).toMatchObject({ passed: true, rawScore: 1 });
    expect(source.value).toMatchObject({ passed: false, rawScore: 0 });
    expect(executor.executed).toEqual(['cand-hash', 'cand-hash', 'cand-hash', 'src-hash', 'src-hash', 'src-hash']);
    expect(suites.findRunInOrg(candidate.value.runId, 'org-1')).toMatchObject({ subjectHash: 'cand-hash', datasetId });
    expect(suites.findRunInOrg(source.value.runId, 'org-1')).toMatchObject({ subjectHash: 'src-hash', datasetId });

    const attached = new MutationEvaluationService(proposals, suites).attach({
      proposalId, organizationId: 'org-1', evaluationRunId: candidate.value.runId, baselineRunId: source.value.runId,
    });
    expect(attached).toMatchObject({
      kind: 'success',
      proposal: { evaluationStatus: 'passed', baselineScore: 0, candidateScore: 1, evaluationRunId: candidate.value.runId, baselineRunId: source.value.runId },
    });
  });

  it('never executes a manifest of another organization\'s capability', async () => {
    const foreign = proposals.create({
      organizationId: 'org-1', sourceHash: 'src-hash', candidateHash: 'foreign-hash', mutationKind: 'prompt', changes: { foreign: true },
      rationale: 'r', expectedOutcome: 'e', authorType: 'human', authorId: 'u', risk: 'low', confidence: 0.5,
    }).id;
    expect(await execute('candidate', { proposalId: foreign })).toEqual({ kind: 'suite-mismatch' });
    expect(executor.executed).toEqual([]);
  });

  it('refuses another organization\'s proposal and another capability\'s cases', async () => {
    expect(await runner.run({ suiteId, proposalId, subject: 'candidate', datasetId }, 'org-2')).toEqual({ kind: 'proposal-not-found' });
    const otherCases = datasets.createInOrg({ capabilityId: 'cap-2', name: 'other' }, 'org-2')!.id;
    expect(await execute('candidate', { datasetId: otherCases })).toEqual({ kind: 'dataset-not-found' });
    expect(executor.executed).toEqual([]);
  });

  it('bounds how many agent executions one run may cost', async () => {
    for (let i = 3; i <= MAX_EXECUTED_CASES; i++) datasets.addCaseInOrg(datasetId, 'org-1', { inputs: '{}', expected: '""' });
    expect(await execute('candidate')).toEqual({ kind: 'too-many-cases' });
    expect(executor.executed).toEqual([]);
  });

  it('fails a case whose execution fails instead of dropping it', async () => {
    executor.execute = async () => ({ status: 'failed', nodeResults: {}, error: 'boom' }) as unknown as ExecutionTrace;
    const result = await execute('candidate');
    expect(result).toMatchObject({ kind: 'success', value: { passed: false, rawScore: 0 } });
  });

  describe('over HTTP', () => {
    let app: FastifyInstance;
    afterEach(async () => app.close());

    const build = async (role: OrgRole) => {
      app = Fastify();
      app.addHook('preHandler', (request, _reply, done) => {
        request.orgContext = testOrgContext('org-1', role);
        done();
      });
      const humanReviewRepo = new HumanReviewRepo(db);
      registerEvalSuiteRoutes(app, {
        suiteRepo: suites,
        humanReviewRepo,
        datasets,
        suiteExecution: new EvalSuiteService(suites, { create: (specs) => new GraderRunner(specs) }, humanReviewRepo, suites),
        subjectRunner: runner,
      });
      await app.ready();
    };

    it('executes for an editor and refuses an approver', async () => {
      await build('editor');
      const ok = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/execute`, payload: { proposalId, subject: 'candidate', datasetId } });
      expect(ok.statusCode).toBe(201);
      await app.close();
      await build('approver');
      const refused = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/execute`, payload: { proposalId, subject: 'candidate', datasetId } });
      expect(refused.statusCode).toBe(403);
    });

    it('keeps the per-trial results of a sealed dataset from everyone but admins, while its scores stay readable', async () => {
      const sealedId = datasets.createInOrg({ capabilityId: 'cap-1', name: 'Held out', sealed: true }, 'org-1')!.id;
      const sealedCase = datasets.addCaseInOrg(sealedId, 'org-1', { inputs: '{"review":"held-out input"}', expected: '"held-out answer"' })!;
      await build('editor');
      const executed = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/execute`, payload: { proposalId, subject: 'candidate', datasetId: sealedId } });
      expect(executed.statusCode).toBe(201);
      expect(executed.json()).toMatchObject({ rawScore: 1, passed: true });
      expect(executed.json()).not.toHaveProperty('results');
      expect(executed.body).not.toContain('held-out answer');
      expect(executed.body).not.toContain(sealedCase.id);
      const runId = executed.json().runId as string;
      const open = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/execute`, payload: { proposalId, subject: 'candidate', datasetId } });
      expect(open.json().results).toHaveLength(3);

      for (const role of ['editor', 'approver', 'viewer'] as const) {
        await app.close();
        await build(role);
        const hidden = await app.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}/runs/${runId}` });
        expect(hidden.statusCode).toBe(200);
        expect(hidden.json()).toMatchObject({ run: { id: runId, rawScore: 1 }, results: [], resultsWithheld: true });
        expect(hidden.body).not.toContain('held-out answer');
        expect((await app.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}/runs/${open.json().runId as string}` })).statusCode).toBe(200);
        const listed = await app.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}/runs` });
        expect(listed.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ id: runId, rawScore: 1 })]));
      }
      await app.close();
      await build('admin');
      const shown = await app.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}/runs/${runId}` });
      expect(shown.statusCode).toBe(200);
      expect(shown.json().results).toHaveLength(1);
    });

    it('never queues a sealed dataset\'s trials for labelling, since every member reads the queue', async () => {
      const sealedId = datasets.createInOrg({ capabilityId: 'cap-1', name: 'Held out', sealed: true }, 'org-1')!.id;
      datasets.addCaseInOrg(sealedId, 'org-1', { inputs: '{"review":"held-out input"}', expected: '"complaint"' });
      const sealedRun = await execute('candidate', { datasetId: sealedId });
      const openRun = await execute('candidate');
      if (sealedRun.kind !== 'success' || openRun.kind !== 'success') throw new Error('runs did not complete');
      await build('admin');
      const sealed = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${sealedRun.value.runId}/label-sample`, payload: { count: 5 } });
      expect(sealed.json()).toEqual({ queued: 0 });
      const opened = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${openRun.value.runId}/label-sample`, payload: { count: 5 } });
      expect(opened.json()).toEqual({ queued: 3 });
      expect(new HumanReviewRepo(db).listOpenInOrg('org-1').map((review) => review.suite_run_id)).toEqual([openRun.value.runId, openRun.value.runId, openRun.value.runId]);
    });

    it('never takes a subject from a caller who grades their own trials', async () => {
      await build('editor');
      const response = await app.inject({
        method: 'POST',
        url: `/api/eval-suites/${suiteId}/run`,
        payload: { trials: [{ caseId: 'c', output: 'complaint' }], subject: { hash: 'cand-hash', datasetId } },
      });
      expect(response.statusCode).toBe(201);
      expect(suites.findRunInOrg(response.json().runId as string, 'org-1')).toMatchObject({ subjectHash: null, datasetId: null });
    });
  });
});
