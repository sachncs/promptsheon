import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { casesFromIntent, hashIntentSpec, IntentSpecSchema, settingsFromIntent, type IntentPlan, type IntentSpec } from '@promptsheon/shared';
import { CapabilitySettingsService } from '../src/application/capability-settings.js';
import { CapabilityVersionSettingsRepo } from '../src/repos/capability-version-settings.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { registerIntentRoutes } from '../src/routes/intent.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { IntentService } from '../src/application/intent-service.js';
import { IntentBuildService } from '../src/application/intent-build-service.js';
import { ArchitectService, architectProgressData, type ArchitectReport, type ArchitectRunView } from '../src/application/architect-service.js';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import type { DurableExecutionWorker } from '../src/application/durable-execution-worker.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { RunEventRepo } from '../src/repos/run-event.js';
import { intentOutcomeProgressData, IntentOutcomeService } from '../src/application/intent-outcome-service.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { Steward, type StewardRunTrace } from '../src/application/steward.js';
import { CriterionVerifier } from '../src/agents/intent/criterion-verifier.js';
import { PlanFailedError, PlannerUnavailableError } from '../src/agents/planner/errors.js';
import type { ExecuteOptions } from '../src/agents/executor/executor.js';
import { AuditChain } from '../src/audit/chain.js';
import { IntentRepo } from '../src/repos/intent.js';
import { ProjectRepo } from '../src/repos/project.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { VersionRepo } from '../src/repos/version.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { PromptScanRepo } from '../src/repos/prompt-scan.js';
import { DecisionStore } from '../src/repos/decisions.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';

const AT = '2026-12-12T00:00:00.000Z';
/** The intent's per-run budget; the evaluation's cap is this times the dev cases. */
const PER_RUN_USD = 0.01;

/**
 * An intent whose four accepted examples plan into three dev cases and one
 * sealed case, asking for `permissions`.
 */
const specWith = (permissions: IntentSpec['permissions']): IntentSpec => IntentSpecSchema.parse({
  goal: 'Tag app reviews.',
  criteria: [{ id: 'tag', given: 'a review', when: 'it is tagged', then: 'it gets one tag' }],
  permissions,
  examples: ['a', 'b', 'c', 'd'].map((id) => ({ id, kind: 'typical', input: `review ${id}`, expectedOutput: `tag ${id}`, status: 'accepted' })),
  budget: { maxCostUsdPerRun: PER_RUN_USD },
});

const planOf = (intent: { id: string; seq: number; spec: IntentSpec }): IntentPlan => ({
  intentId: intent.id,
  intentSeq: intent.seq,
  intentHash: hashIntentSpec(intent.spec),
  nodes: [{ id: 'tagger', name: 'Tagger', description: 'Tags a review', goal: 'Tag each review', suggestedPrompt: 'You tag one app review.' }],
  edges: [],
  splitReasons: {},
  ...casesFromIntent(intent.spec),
  grantRequests: intent.spec.permissions,
  ...(settingsFromIntent(intent.spec).length > 0 ? { settings: settingsFromIntent(intent.spec) } : {}),
});

/** Resolves once `released` resolves or `signal` aborts, as a run held mid-way that a cancel or shutdown stops. */
const holdUntil = (released: Promise<void>, signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  void released.then(resolve);
  if (signal?.aborted) resolve();
  signal?.addEventListener('abort', () => resolve(), { once: true });
});

/** What the scripted agent does on each run. */
interface AgentScript {
  output: string;
  /** What a run spends: a fixed amount, or all the budget it is given. */
  cost: number | 'all';
  /** Called as each run starts, to cancel or hold it. */
  onRun?: (options: ExecuteOptions) => Promise<void> | void;
  /** What a run spent before a cancel or shutdown stopped it; nothing when unset. */
  cancelledCost?: number;
}

describe('architect', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let repo: IntentRepo;
  let decisions: DecisionStore;
  let caller: OrgContext | undefined;
  let a: SeededTenant;
  let b: SeededTenant;
  let projectId: string;
  let otherOrgProjectId: string;
  let architect: ArchitectService;
  let builds: IntentBuildService;
  let queue: DurableExecutionService;
  let worker: DurableExecutionWorker;
  let jobs: ExecutionJobRepo;
  let plannerCalls: number;
  let plannerFailure: Error | null;
  let runs: ExecuteOptions[];
  let agent: AgentScript;
  /** What one verification call costs. */
  let verifyCost: number;

  /** A confirmed, not yet planned intent in tenant a's workspace. */
  const confirmedIntent = (permissions: IntentSpec['permissions'] = []): string => {
    const id = randomUUID();
    const spec = specWith(permissions);
    repo.create({ id, orgId: a.orgId, workspaceId: a.workspaceId, request: 'tag reviews', createdBy: a.userId, createdAt: AT },
      { hash: hashIntentSpec(spec), spec, restatement: 'r', questions: [], cause: 'elicited', createdBy: a.userId, createdAt: AT });
    repo.confirm(id, a.orgId, 1, AT);
    return id;
  };
  const architectRun = (id: string, payload: unknown = { projectId }) => app.inject({ method: 'POST', url: `/api/intents/${id}/architect`, payload: payload as object });
  /** Start a run and answer at once with it, as the page does. */
  const startRun = (id: string, payload: unknown = { projectId }) => app.inject({ method: 'POST', url: `/api/intents/${id}/architect`, payload: payload as object, headers: { prefer: 'respond-async' } });
  const readRun = (id: string, jobId: string) => app.inject({ method: 'GET', url: `/api/intents/${id}/architect/${jobId}` });
  const cancelRun = (id: string, jobId: string) => app.inject({ method: 'POST', url: `/api/intents/${id}/architect/${jobId}/cancel` });
  /** Read the run until `done` holds of it. */
  const waitForRun = async (id: string, jobId: string, done: (run: ArchitectRunView) => boolean): Promise<ArchitectRunView> => {
    for (let poll = 0; poll < 400; poll += 1) {
      const response = await readRun(id, jobId);
      if (response.statusCode === 200 && done(response.json<ArchitectRunView>())) return response.json<ArchitectRunView>();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`architect run ${jobId} did not reach the expected state`);
  };
  const startWorker = (workerId: string, limits: { leaseMs?: number; maxExecutionMs?: number } = {}): DurableExecutionWorker => {
    const started = queue.createWorker({ workerId, pollMs: 2, leaseMs: limits.leaseMs ?? 2_000, maxBackoffMs: 1, random: () => 0, ...(limits.maxExecutionMs === undefined ? {} : { maxExecutionMs: limits.maxExecutionMs }) });
    started.start();
    return started;
  };
  const decisionsOf = (orgId: string, id: string) => decisions.list(orgId, { subjectKind: 'intent', subjectId: id, limit: 100 }).filter((record) => record.action.startsWith('architect.'));
  const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  beforeEach(async () => {
    db = buildTestDb();
    a = seedTenant(db, 'a');
    b = seedTenant(db, 'b');
    repo = new IntentRepo(db);
    decisions = new DecisionStore(db);
    const projects = new ProjectRepo(db);
    projectId = projects.createInOrg({ workspaceId: a.workspaceId, name: 'Reviews' }, a.orgId)?.id ?? '';
    otherOrgProjectId = projects.createInOrg({ workspaceId: b.workspaceId, name: 'Theirs' }, b.orgId)?.id ?? '';
    plannerCalls = 0;
    plannerFailure = null;
    runs = [];
    agent = { output: 'tag: praise', cost: 0.001 };
    verifyCost = 0.0001;

    const refuse = () => { throw new Error('no elicitation is expected'); };
    const intents = new IntentService({
      repo,
      elicitor: { elicit: refuse, refine: refuse },
      planner: {
        plan: async (_organizationId, intent) => {
          plannerCalls += 1;
          if (plannerFailure) throw plannerFailure;
          return planOf(intent);
        },
      },
      workspaceInOrg: () => true,
    });
    const capabilities = new CapabilityRepo(db);
    const datasets = new DatasetRepo(db);
    builds = new IntentBuildService({
      intents: repo, projects, capabilities, versions: new VersionRepo(db), manifests: new ManifestRepo(db), datasets,
      promptScans: new PromptScanRepo(db), atomically: (work) => db.transaction(work)(),
      settings: new CapabilitySettingsService({ settings: new CapabilityVersionSettingsRepo(db), vault: new VaultRepo(db, new LocalKms(db)) }),
    });
    const steward = new Steward({
      runner: {
        execute: async (_manifestHash, options): Promise<StewardRunTrace> => {
          runs.push(options);
          await agent.onRun?.(options);
          if (options.signal?.aborted) return { status: 'cancelled', totalCost: agent.cancelledCost ?? 0, error: 'cancelled', nodeResults: {} };
          const cost = agent.cost === 'all' ? options.maxCostUsd ?? 0 : agent.cost;
          return { status: 'completed', totalCost: cost, nodeResults: { tagger: { output: agent.output } } };
        },
      },
      // Met when the result carries a tag.
      verifierFor: (_organizationId, onSpent) => new CriterionVerifier(async (_system, payload, schema) => {
        onSpent(verifyCost);
        const met = (JSON.parse(payload) as { result: string }).result.startsWith('tag:');
        return schema.parse({ met, evidence: met ? 'the result is a tag' : 'no tag in the result' });
      }),
    });
    const governor = new AutonomyGovernor({ store: decisions, audit: new AuditChain(db, false) });
    const refuseRun = () => { throw new Error('no agent specification or manifest run is expected'); };
    jobs = new ExecutionJobRepo(db);
    queue = new DurableExecutionService(jobs, { get: refuseRun }, { execute: refuseRun }, new ExecutionCheckpointRepo(db));
    const runEvents = new RunEventRepo(db);
    architect = new ArchitectService({
      intents,
      builds,
      capabilityProject: (capabilityId, organizationId) => capabilities.findByIdInOrg(capabilityId, organizationId)?.projectId ?? null,
      projectWorkspace: (id, organizationId) => projects.findByIdInOrg(id, organizationId)?.workspaceId ?? null,
      datasetCases: (datasetId, organizationId) => datasets.findCasesInOrg(datasetId, organizationId),
      steward,
      decisions: governor,
      jobs: queue,
      progress: {
        publish: (organizationId, jobId, event) => { runEvents.append(organizationId, jobId, { type: 'progress', executionId: jobId, data: architectProgressData(jobId, event), timestamp: AT }); },
        read: (organizationId, jobId) => runEvents.listAfter(organizationId, jobId, 0).map((event) => event.data),
      },
    });
    queue.serveArchitectRuns({ run: (job, context) => architect.runJob(job, context), timedOut: (job, cause) => architect.recordTimedOut(job, cause) });
    const outcomes = new IntentOutcomeService({
      intents, builds, steward, decisions: governor, jobs: queue,
      progress: {
        publish: (organizationId, jobId, event) => { runEvents.append(organizationId, jobId, { type: 'progress', executionId: jobId, data: intentOutcomeProgressData(jobId, event), timestamp: AT }); },
        read: (organizationId, jobId) => runEvents.listAfter(organizationId, jobId, 0).map((event) => event.data),
      },
    });
    queue.serveIntentOutcomes({ run: (job, context) => outcomes.runJob(job, context) });
    worker = startWorker('architect-test');
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerIntentRoutes(app, intents, builds, outcomes, architect);
    await app.ready();
    caller = testOrgContext(a.orgId, 'editor', a.userId);
  });
  afterEach(async () => {
    caller = undefined;
    await worker.stop();
    await app.close();
    db.close();
  });

  it('refuses an intent with no confirmed version and leaves nothing behind', async () => {
    const id = randomUUID();
    const spec = specWith([]);
    repo.create({ id, orgId: a.orgId, workspaceId: a.workspaceId, request: 'tag reviews', createdBy: a.userId, createdAt: AT },
      { hash: hashIntentSpec(spec), spec, restatement: 'r', questions: [], cause: 'elicited', createdBy: a.userId, createdAt: AT });
    const response = await architectRun(id);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'INTENT_NOT_CONFIRMED' } });
    expect(plannerCalls).toBe(0);
    expect(count('intent_builds')).toBe(0);
    expect(decisionsOf(a.orgId, id)).toEqual([]);
  });

  it('plans, builds and evaluates the confirmed version on its dev cases, recording each step as the caller\'s decision', async () => {
    const id = confirmedIntent();
    const response = await architectRun(id);
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json<ArchitectReport>();
    expect(report).toMatchObject({ intentId: id, intentSeq: 1, status: 'built', pendingGrants: [] });
    expect(report.steps.map((step) => `${step.step}:${step.outcome}`)).toEqual(['plan:done', 'build:done', 'grants:done', 'evaluate:done']);
    expect(plannerCalls).toBe(1);

    const [build] = builds.builds(a.orgId, id);
    expect(report.buildId).toBe(build?.id);
    expect(report.manifestHash).toBe(build?.manifestHash);
    // Three dev cases, each delivered once; the sealed case is never run.
    expect(report.evaluation).toMatchObject({ datasetId: build?.devDatasetId, totalCases: 3, cases: 3, evaluated: 3, passed: 3, passRate: 1, stoppedReason: null });
    expect(runs.map((run) => run.inputs)).toEqual([{ input: 'review a' }, { input: 'review b' }, { input: 'review d' }]);
    expect(report.evaluation?.costUsd).toBeCloseTo(3 * (0.001 + 0.0001), 10);
    expect(count('releases')).toBe(0);

    const recorded = decisionsOf(a.orgId, id);
    expect(recorded.map((record) => record.action).sort()).toEqual(['architect.build', 'architect.evaluate', 'architect.grants', 'architect.plan']);
    for (const record of recorded) expect(record).toMatchObject({ actorKind: 'person', actorId: a.userId, autonomyLevel: null });
    expect(recorded.find((record) => record.action === 'architect.evaluate')?.costUsd).toBeCloseTo(report.evaluation?.costUsd ?? -1, 10);
    expect(new Set(report.steps.map((step) => step.decisionId))).toEqual(new Set(recorded.map((record) => record.id)));
  });

  it('stops before evaluating a build that has no value for a setting the intent declares, naming it and running nothing', async () => {
    const id = confirmedIntent([{ resource: 'Go-live cutoff configuration setting', access: 'read', reason: 'to skip older reviews' }]);
    const response = await architectRun(id);
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json<ArchitectReport>();
    expect(report.status).toBe('failed');
    expect(report.steps.map((step) => `${step.step}:${step.outcome}`)).toEqual(['plan:done', 'build:done', 'evaluate:failed']);
    expect(report.steps.at(-1)?.detail).toContain('"Go-live cutoff"');
    expect(builds.builds(a.orgId, id)[0]?.settings).toEqual([expect.objectContaining({ key: 'go-live-cutoff', set: false })]);
    expect(runs).toEqual([]);
  });

  it('reports a failed case against the pass rate', async () => {
    const id = confirmedIntent();
    agent.output = 'no idea';
    const report = (await architectRun(id)).json<ArchitectReport>();
    expect(report.status).toBe('built');
    expect(report.evaluation).toMatchObject({ evaluated: 3, passed: 0, passRate: 0 });
    expect(report.evaluation?.results[0]).toMatchObject({ status: 'incomplete', missing: ['tag'] });
  });

  it('stops at pending access requests without evaluating or deciding them, then evaluates once another person decides', async () => {
    const id = confirmedIntent([{ resource: 'knowledge.search', access: 'read', reason: 'to look up product names' }]);
    const report = (await architectRun(id)).json<ArchitectReport>();
    expect(report.status).toBe('awaiting-grants');
    expect(report.evaluation).toBeNull();
    expect(report.steps.map((step) => `${step.step}:${step.outcome}`)).toEqual(['plan:done', 'build:done', 'grants:waiting']);
    expect(report.pendingGrants).toEqual([expect.objectContaining({ resource: 'knowledge.search', status: 'pending', decidedBy: null })]);
    expect(runs).toEqual([]);
    const grant = builds.builds(a.orgId, id)[0]?.grants[0];
    expect(grant).toMatchObject({ status: 'pending', decidedBy: null, decidedAt: null });
    expect(decisionsOf(a.orgId, id).map((record) => record.action)).not.toContain('architect.evaluate');

    // A second run still waits: nothing is rebuilt, so no new request appears.
    const again = (await architectRun(id)).json<ArchitectReport>();
    expect(again).toMatchObject({ status: 'awaiting-grants', buildId: report.buildId });
    expect(again.steps.map((step) => `${step.step}:${step.outcome}`)).toEqual(['plan:reused', 'build:reused', 'grants:waiting']);
    expect(count('intent_builds')).toBe(1);

    builds.decideGrant(a.orgId, id, grant?.id ?? '', 'user-a-approver', 'granted');
    const evaluated = (await architectRun(id)).json<ArchitectReport>();
    expect(evaluated).toMatchObject({ status: 'built', buildId: report.buildId, pendingGrants: [] });
    expect(evaluated.evaluation).toMatchObject({ evaluated: 3, passed: 3 });
    expect(plannerCalls).toBe(1);
  });

  it('gives each dev case at most the per-run budget and stops when a case overspends, so the cap holds', async () => {
    const id = confirmedIntent();
    // Every run spends all it is given, and verification costs more than the Steward reserves for it.
    agent.cost = 'all';
    verifyCost = 0.004;
    const report = (await architectRun(id)).json<ArchitectReport>();
    expect(report.status).toBe('built');
    const evaluation = report.evaluation;
    expect(evaluation?.capUsd).toBeCloseTo(3 * PER_RUN_USD, 10);
    expect(evaluation?.costUsd).toBeLessThanOrEqual(evaluation?.capUsd ?? 0);
    expect(evaluation?.stoppedReason).toMatch(/evaluation stopped to keep within the cap/);
    expect(evaluation?.evaluated).toBe(1);
    expect(evaluation?.passRate).toBeCloseTo(1 / 3, 10);
    for (const run of runs) expect(run.maxCostUsd).toBeLessThanOrEqual(PER_RUN_USD);
  });

  it('never gives the cases more than the cap in all', async () => {
    const id = confirmedIntent();
    agent.cost = 'all';
    verifyCost = 0;
    const report = (await architectRun(id)).json<ArchitectReport>();
    expect(report.evaluation?.evaluated).toBe(3);
    const given = report.evaluation?.results.reduce((sum, result) => sum + result.budgetUsd, 0) ?? Infinity;
    expect(given).toBeLessThanOrEqual((report.evaluation?.capUsd ?? 0) + 1e-12);
    expect(report.evaluation?.costUsd).toBeLessThanOrEqual((report.evaluation?.capUsd ?? 0) + 1e-12);
  });

  it('stops when the caller cancels, without evaluating the remaining cases', async () => {
    const id = confirmedIntent();
    const cancel = new AbortController();
    agent.onRun = () => cancel.abort();
    const report = await architect.run(a.orgId, id, a.userId, { projectId, signal: cancel.signal });
    expect(report.status).toBe('cancelled');
    expect(runs).toHaveLength(1);
    expect(report.steps.at(-1)).toMatchObject({ step: 'evaluate', outcome: 'cancelled' });
    expect(decisionsOf(a.orgId, id).find((record) => record.action === 'architect.evaluate')?.evidence).toMatchObject({ outcome: 'cancelled', evaluated: 0 });
  });

  it('does nothing when cancelled before it starts', async () => {
    const id = confirmedIntent();
    const cancel = new AbortController();
    cancel.abort();
    const report = await architect.run(a.orgId, id, a.userId, { projectId, signal: cancel.signal });
    expect(report).toMatchObject({ status: 'cancelled', buildId: null });
    expect(plannerCalls).toBe(0);
    expect(count('intent_builds')).toBe(0);
  });

  it('keeps organizations apart: another organization\'s intent or project is not found', async () => {
    const id = confirmedIntent();
    caller = testOrgContext(b.orgId, 'admin', b.userId);
    expect((await architectRun(id, {})).statusCode).toBe(404);
    caller = testOrgContext(a.orgId, 'editor', a.userId);
    const response = await architectRun(id, { projectId: otherOrgProjectId });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND', message: 'project not found' } });
    expect(count('intent_builds')).toBe(0);
    expect(decisionsOf(b.orgId, id)).toEqual([]);
    expect(runs).toEqual([]);
  });

  it('is for writers: a viewer is refused before anything runs', async () => {
    const id = confirmedIntent();
    caller = testOrgContext(a.orgId, 'viewer', a.userId);
    expect((await architectRun(id)).statusCode).toBe(403);
    expect(plannerCalls).toBe(0);
    expect(decisionsOf(a.orgId, id)).toEqual([]);
  });

  it('validates its body and needs a project only for a first build', async () => {
    const id = confirmedIntent();
    for (const invalid of [{ projectId: 'not-a-uuid' }, { projectId, extra: true }, { projectId, capabilityName: '' }, { projectId, capabilityName: 'x'.repeat(201) }]) {
      const response = await architectRun(id, invalid);
      expect(response.statusCode).toBe(422);
      expect(response.json<{ error: { code: string } }>().error.code).not.toBe('PROJECT_REQUIRED');
    }
    const missing = await architectRun(id, {});
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toMatchObject({ error: { code: 'PROJECT_REQUIRED' } });
    expect(count('intent_builds')).toBe(0);

    expect((await architectRun(id)).json<ArchitectReport>().status).toBe('built');
    // A later version is rebuilt into the same capability without naming the project again.
    const spec = { ...specWith([]), goal: 'Tag app reviews in one word.' };
    repo.appendVersion(id, a.orgId, 1, { hash: hashIntentSpec(spec), spec, restatement: 'r', questions: [], cause: 'answered', createdBy: a.userId, createdAt: AT });
    repo.confirm(id, a.orgId, 2, AT);
    const rebuilt = (await architectRun(id, {})).json<ArchitectReport>();
    expect(rebuilt).toMatchObject({ status: 'built', intentSeq: 2 });
    const [newest, first] = builds.builds(a.orgId, id);
    expect(newest?.capabilityId).toBe(first?.capabilityId);
    expect(newest?.version).toBe(2);
  });

  it('runs one architect at a time per intent', async () => {
    const id = confirmedIntent();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => { started = resolve; });
    agent.onRun = async (options) => { started(); await holdUntil(held, options.signal); };
    const first = await startRun(id);
    expect(first.statusCode, first.body).toBe(202);
    await running;
    const second = await architectRun(id);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: { code: 'ARCHITECT_BUSY' } });
    agent.onRun = undefined;
    release();
    expect((await waitForRun(id, first.json<ArchitectRunView>().jobId, (run) => run.state === 'completed')).report?.status).toBe('built');
    expect((await architectRun(id)).statusCode).toBe(200);
  });

  it('over a real connection, delivers an outcome while its caller waits and cancels it once the caller goes away', async () => {
    const id = confirmedIntent();
    expect((await architectRun(id)).json<ArchitectReport>().status).toBe('built');
    runs = [];
    // A run takes a while, as a real one does, so it is still going after the request's body has been read.
    agent.onRun = () => new Promise((resolve) => setTimeout(resolve, 50));
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const post = (signal?: AbortSignal) => fetch(`${address}/api/intents/${id}/outcomes`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inputs: { input: 'review z' } }), ...(signal ? { signal } : {}),
    });
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'delivered' });
    expect(runs[0]?.signal?.aborted).toBe(false);

    runs = [];
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const never = new Promise<void>(() => undefined);
    agent.onRun = async (options) => { started(); await holdUntil(never, options.signal); };
    const leaving = new AbortController();
    const abandoned = post(leaving.signal).catch(() => 'gone');
    await running;
    leaving.abort();
    expect(await abandoned).toBe('gone');
    for (let poll = 0; poll < 100 && !runs[0]?.signal?.aborted; poll += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runs[0]?.signal?.aborted).toBe(true);
  });

  describe('as a durable job', () => {
    it('answers at once with the queued run, which runs without the request and keeps its report readable afterwards', async () => {
      const id = confirmedIntent();
      const started = await startRun(id);
      expect(started.statusCode, started.body).toBe(202);
      const run = started.json<ArchitectRunView>();
      expect(run).toMatchObject({ intentId: id, state: 'queued', startedBy: a.userId, report: null, error: null });
      expect(started.headers['location']).toBe(`/api/intents/${id}/architect/${run.jobId}`);

      const ended = await waitForRun(id, run.jobId, (view) => view.state === 'completed');
      expect(ended.report).toMatchObject({ intentId: id, status: 'built', evaluation: { evaluated: 3, passed: 3 } });
      expect(ended.progress).toMatchObject({ current: null, cases: { done: 3, total: 3 } });
      expect(ended.progress.steps.map((step) => `${step.step}:${step.outcome}`)).toEqual(['plan:done', 'build:done', 'grants:done', 'evaluate:done']);
      expect(ended.progress.steps).toEqual(ended.report?.steps);
      expect(ended.progress.results).toEqual(ended.report?.evaluation?.results);

      // A page opened later finds the intent's newest run, ended, with its report.
      const latest = await app.inject({ method: 'GET', url: `/api/intents/${id}/architect` });
      expect(latest.json<{ run: ArchitectRunView }>().run).toMatchObject({ jobId: run.jobId, state: 'completed', report: { status: 'built' } });
    });

    it('shows each step and dev case as it goes', async () => {
      const id = confirmedIntent();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      agent.onRun = (options) => (runs.length === 2 ? holdUntil(held, options.signal) : undefined);
      const { jobId } = (await startRun(id)).json<ArchitectRunView>();

      const midway = await waitForRun(id, jobId, (view) => view.progress.results.length === 1);
      expect(midway).toMatchObject({ state: 'running', report: null, progress: { current: 'evaluate', cases: { done: 1, total: 3 } } });
      expect(midway.progress.steps.map((step) => step.step)).toEqual(['plan', 'build', 'grants']);
      // Reopening the page attaches to the run under way.
      const latest = await app.inject({ method: 'GET', url: `/api/intents/${id}/architect` });
      expect(latest.json<{ run: ArchitectRunView }>().run).toMatchObject({ jobId, state: 'running' });

      release();
      expect((await waitForRun(id, jobId, (view) => view.state === 'completed')).report?.status).toBe('built');
    });

    it('stops spending when the person who started it cancels: the case under way is cancelled and no further case runs', async () => {
      const id = confirmedIntent();
      let started: () => void = () => undefined;
      const running = new Promise<void>((resolve) => { started = resolve; });
      const never = new Promise<void>(() => undefined);
      agent.onRun = async (options) => { started(); await holdUntil(never, options.signal); };
      const { jobId } = (await startRun(id)).json<ArchitectRunView>();
      await running;

      const cancelled = await cancelRun(id, jobId);
      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expect(cancelled.json<ArchitectRunView>().state).toBe('cancelled');
      const ended = await waitForRun(id, jobId, (view) => view.progress.steps.some((step) => step.step === 'evaluate'));
      expect(ended).toMatchObject({ state: 'cancelled', report: null });
      expect(ended.progress.steps.at(-1)).toMatchObject({ step: 'evaluate', outcome: 'cancelled' });
      // The run under way saw the cancel, and nothing more was started.
      expect(runs).toHaveLength(1);
      expect(runs[0]?.signal?.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(runs).toHaveLength(1);
      expect(jobs.get(a.orgId, jobId).state).toBe('cancelled');
      expect(decisionsOf(a.orgId, id).find((record) => record.action === 'architect.evaluate')?.evidence).toMatchObject({ outcome: 'cancelled', evaluated: 0 });
      // Cancelling again changes nothing; the intent is free for a new run.
      expect((await cancelRun(id, jobId)).json<ArchitectRunView>().state).toBe('cancelled');
      agent.onRun = undefined;
      expect((await architectRun(id)).statusCode).toBe(200);
    });

    it('lets only the person who started it, or an admin, cancel it', async () => {
      const id = confirmedIntent();
      const never = new Promise<void>(() => undefined);
      agent.onRun = (options) => holdUntil(never, options.signal);
      const { jobId } = (await startRun(id)).json<ArchitectRunView>();

      caller = testOrgContext(a.orgId, 'editor', 'another-editor');
      const refused = await cancelRun(id, jobId);
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ error: { code: 'ARCHITECT_CANCEL_FORBIDDEN' } });
      caller = testOrgContext(a.orgId, 'viewer', a.userId);
      expect((await cancelRun(id, jobId)).statusCode).toBe(403);
      expect(jobs.get(a.orgId, jobId).state).not.toBe('cancelled');

      caller = testOrgContext(a.orgId, 'admin', 'an-admin');
      expect((await cancelRun(id, jobId)).json<ArchitectRunView>().state).toBe('cancelled');
    });

    it('keeps another organization from reading or cancelling a run', async () => {
      const id = confirmedIntent();
      const never = new Promise<void>(() => undefined);
      agent.onRun = (options) => holdUntil(never, options.signal);
      const { jobId } = (await startRun(id)).json<ArchitectRunView>();

      caller = testOrgContext(b.orgId, 'admin', b.userId);
      expect((await readRun(id, jobId)).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/intents/${id}/architect` })).statusCode).toBe(404);
      expect((await cancelRun(id, jobId)).statusCode).toBe(404);
      expect(jobs.get(a.orgId, jobId).state).not.toBe('cancelled');
      // Nor is a run found under another intent of the same organization.
      caller = testOrgContext(a.orgId, 'editor', a.userId);
      expect((await readRun(confirmedIntent(), jobId)).statusCode).toBe(404);
    });

    it('resumes after a shutdown from the cases it saved, without recording a stop for it', async () => {
      const id = confirmedIntent();
      let started: () => void = () => undefined;
      const secondCase = new Promise<void>((resolve) => { started = resolve; });
      const never = new Promise<void>(() => undefined);
      agent.onRun = async (options) => {
        if (runs.length !== 2) return;
        started();
        await holdUntil(never, options.signal);
      };
      const { jobId } = (await startRun(id)).json<ArchitectRunView>();
      await secondCase;
      await worker.stop();
      expect(jobs.get(a.orgId, jobId).state).toBe('queued');
      expect(decisionsOf(a.orgId, id).map((record) => record.action)).not.toContain('architect.evaluate');

      agent.onRun = undefined;
      worker = startWorker('architect-test-after-restart');
      const ended = await waitForRun(id, jobId, (view) => view.state === 'completed');
      expect(ended.report?.evaluation).toMatchObject({ evaluated: 3, passed: 3 });
      // The first case was not delivered again: one run before the shutdown, the interrupted one, then the two left.
      expect(runs.map((run) => run.inputs)).toEqual([{ input: 'review a' }, { input: 'review b' }, { input: 'review b' }, { input: 'review d' }]);
      expect(ended.progress.steps.map((step) => `${step.step}:${step.outcome}`)).toEqual(['plan:reused', 'build:reused', 'grants:done', 'evaluate:done']);
      expect(decisionsOf(a.orgId, id).filter((record) => record.action === 'architect.evaluate')).toHaveLength(1);
    });

    it('continues a dev case a shutdown interrupts from the attempt it was on, counting what the interrupted attempt spent toward the case and the cap', async () => {
      const id = confirmedIntent();
      let started: () => void = () => undefined;
      const secondAttempt = new Promise<void>((resolve) => { started = resolve; });
      const never = new Promise<void>(() => undefined);
      agent.cancelledCost = 0.004;
      agent.onRun = async (options) => {
        // The second dev case's first result misses its tag, so the Steward revises it; the revision runs until the shutdown.
        agent.output = runs.length === 2 ? 'untagged' : 'tag: praise';
        if (runs.length !== 3) return;
        started();
        await holdUntil(never, options.signal);
      };
      const { jobId } = (await startRun(id)).json<ArchitectRunView>();
      await secondAttempt;
      await worker.stop();
      expect(jobs.get(a.orgId, jobId).state).toBe('queued');

      agent.onRun = undefined;
      agent.output = 'tag: praise';
      worker = startWorker('architect-test-after-restart');
      const ended = await waitForRun(id, jobId, (view) => view.state === 'completed');
      // Case b's first attempt is not run again: its revision is redone, with the reviewer's note, then case d runs.
      expect(runs.map((run) => run.inputs)).toEqual([{ input: 'review a' }, { input: 'review b' }, { input: 'review b' }, { input: 'review b' }, { input: 'review d' }]);
      expect(runs[3]?.memory).toHaveLength(1);
      // The redo gets what the case's budget leaves after the first attempt, the interrupted run and the verification reserve.
      expect(runs[3]?.maxCostUsd).toBeCloseTo(PER_RUN_USD - (0.001 + 0.0001) - 0.004 - 0.002, 10);
      const caseB = ended.report?.evaluation?.results.find((result) => result.status === 'delivered' && result.executionIds.length === 2);
      expect(caseB?.costUsd).toBeCloseTo(0.0011 + 0.004 + 0.0011, 10);
      expect(ended.report?.evaluation).toMatchObject({ evaluated: 3, passed: 3, costUsd: expect.closeTo(0.0011 * 4 + 0.004, 10) });
    });

    it('records a run that runs out of time once, on the step under way, with what its evaluation spent', async () => {
      const id = confirmedIntent();
      await worker.stop();
      worker = startWorker('architect-test-time-limit', { leaseMs: 300, maxExecutionMs: 300 });
      // The first dev case is delivered; the second runs until the time limit stops it.
      agent.onRun = (options) => (runs.length === 2 ? holdUntil(new Promise<void>(() => undefined), options.signal) : undefined);
      const { jobId } = (await startRun(id)).json<ArchitectRunView>();

      const ended = await waitForRun(id, jobId, (view) => view.state === 'timed-out');
      expect(ended).toMatchObject({ report: null, error: expect.stringMatching(/maximum duration/) });
      const build = builds.currentBuild(a.orgId, id);
      const timedOut = decisionsOf(a.orgId, id).filter((record) => record.evidence['outcome'] === 'timed-out');
      expect(timedOut).toEqual([expect.objectContaining({
        action: 'architect.evaluate', actorId: a.userId, costUsd: expect.closeTo(0.001 + 0.0001, 10),
        evidence: expect.objectContaining({ outcome: 'timed-out', intentSeq: 1, buildId: build?.id, costUsd: expect.closeTo(0.0011, 10) }),
      })]);
      // Nothing else was recorded for the step it was on.
      expect(decisionsOf(a.orgId, id).filter((record) => record.action === 'architect.evaluate')).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(decisionsOf(a.orgId, id).filter((record) => record.action === 'architect.evaluate')).toHaveLength(1);
    });

    it('answers a waiting caller with the report, and refuses what could never run before queueing it', async () => {
      const id = confirmedIntent();
      const missing = await architectRun(id, {});
      expect(missing.json()).toMatchObject({ error: { code: 'PROJECT_REQUIRED' } });
      expect((await app.inject({ method: 'GET', url: `/api/intents/${id}/architect` })).json()).toEqual({ run: null });
      expect((await architectRun(id)).json<ArchitectReport>().status).toBe('built');
    });
  });

  it('reports a planning failure as a failed step, without the planner\'s internal error', async () => {
    const id = confirmedIntent();
    plannerFailure = new PlannerUnavailableError('connect ECONNREFUSED 10.0.0.7:443 key=sk-secret');
    const report = (await architectRun(id)).json<ArchitectReport>();
    expect(report).toMatchObject({ status: 'failed', buildId: null, evaluation: null });
    expect(report.steps).toEqual([expect.objectContaining({ step: 'plan', outcome: 'failed', detail: 'the planner could not reach its model; try again later' })]);
    expect(JSON.stringify(report)).not.toMatch(/ECONNREFUSED|sk-secret/);
    expect(JSON.stringify(decisionsOf(a.orgId, id))).not.toMatch(/ECONNREFUSED|sk-secret/);

    plannerFailure = new PlanFailedError('the plan has no agents');
    const failed = (await architectRun(id)).json<ArchitectReport>();
    expect(failed.steps[0]).toMatchObject({ outcome: 'failed', detail: 'planning failed: the plan has no agents' });
    expect(count('intent_builds')).toBe(0);
  });
});
