import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { casesFromIntent, hashIntentSpec, IntentSpecSchema, type IntentPlan, type IntentSpec } from '@promptsheon/shared';
import { registerIntentRoutes } from '../src/routes/intent.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { IntentService } from '../src/application/intent-service.js';
import { IntentBuildService } from '../src/application/intent-build-service.js';
import { ArchitectService, type ArchitectReport } from '../src/application/architect-service.js';
import { IntentOutcomeService } from '../src/application/intent-outcome-service.js';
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
});

/** What the scripted agent does on each run. */
interface AgentScript {
  output: string;
  /** What a run spends: a fixed amount, or all the budget it is given. */
  cost: number | 'all';
  /** Called as each run starts, to cancel or hold it. */
  onRun?: (options: ExecuteOptions) => Promise<void> | void;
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
    });
    const steward = new Steward({
      runner: {
        execute: async (_manifestHash, options): Promise<StewardRunTrace> => {
          runs.push(options);
          await agent.onRun?.(options);
          if (options.signal?.aborted) return { status: 'cancelled', totalCost: 0, error: 'cancelled', nodeResults: {} };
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
    architect = new ArchitectService({
      intents,
      builds,
      capabilityProject: (capabilityId, organizationId) => capabilities.findByIdInOrg(capabilityId, organizationId)?.projectId ?? null,
      datasetCases: (datasetId, organizationId) => datasets.findCasesInOrg(datasetId, organizationId),
      steward,
      decisions: governor,
    });
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerIntentRoutes(app, intents, builds, new IntentOutcomeService({ intents, builds, steward, decisions: governor }), architect);
    await app.ready();
    caller = testOrgContext(a.orgId, 'editor', a.userId);
  });
  afterEach(async () => {
    caller = undefined;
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
    agent.onRun = async () => { started(); await held; };
    const first = architect.run(a.orgId, id, a.userId, { projectId });
    await running;
    const second = await architectRun(id);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: { code: 'ARCHITECT_BUSY' } });
    agent.onRun = undefined;
    release();
    expect((await first).status).toBe('built');
    expect((await architectRun(id)).statusCode).toBe(200);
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
