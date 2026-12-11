import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerIntentRoutes } from '../src/routes/intent.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { IntentService, type IntentPlanView, type IntentView } from '../src/application/intent-service.js';
import { ELICITATION_MAX_OUTPUT_TOKENS, IntentElicitationAgent } from '../src/agents/intent/elicitation.js';
import { INTENT_PLANNER_MAX_OUTPUT_TOKENS, IntentPlanner } from '../src/agents/planner/intent-planner.js';
import { IntentRepo } from '../src/repos/intent.js';
import { IntentBuildService } from '../src/application/intent-build-service.js';
import { ProjectRepo } from '../src/repos/project.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { VersionRepo } from '../src/repos/version.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { hashIntentSpec, IntentSpecSchema } from '@promptsheon/shared';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

const REQUEST = 'Build an agent that summarises each new GitHub issue in our repository into one sentence and suggests a label from bug, feature or question. It only suggests; a maintainer applies the label.';

describe('intent routes', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let replay: ClaudeReplay;
  let caller: OrgContext | undefined;
  let a: SeededTenant;
  let b: SeededTenant;

  beforeEach(async () => {
    replay = await startClaude('intent-routes');
    db = buildTestDb();
    a = seedTenant(db, 'a');
    b = seedTenant(db, 'b');
    const workspaces = new WorkspaceRepo(db);
    const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });
    const spend = new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 2, capabilityDailyUsd: 2, ledger: new SqliteCostLedger(db) });
    const service = new IntentService({
      repo: new IntentRepo(db),
      elicitor: new IntentElicitationAgent(config, { modelFactory: () => claudeModel(replay, ELICITATION_MAX_OUTPUT_TOKENS), spend }),
      planner: new IntentPlanner(config, { modelFactory: () => claudeModel(replay, INTENT_PLANNER_MAX_OUTPUT_TOKENS), spend }),
      workspaceInOrg: (workspaceId, organizationId) => workspaces.findByIdInOrg(workspaceId, organizationId) !== null,
    });
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerIntentRoutes(app, service, new IntentBuildService({
      intents: new IntentRepo(db),
      projects: new ProjectRepo(db),
      capabilities: new CapabilityRepo(db),
      versions: new VersionRepo(db),
      manifests: new ManifestRepo(db),
      datasets: new DatasetRepo(db),
      atomically: (work) => db.transaction(work)(),
    }));
    await app.ready();
    caller = testOrgContext(a.orgId, 'editor', a.userId);
  });
  afterEach(async () => {
    caller = undefined;
    await app.close();
    db.close();
    await replay.close();
  });

  const post = async (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as object });

  it('takes a request through questions and example review to a confirmed intent', async () => {
    const created = await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST });
    expect(created.statusCode, created.body).toBe(201);
    let intent = created.json<IntentView>();
    expect(intent).toMatchObject({ workspaceId: a.workspaceId, confirmedSeq: null, head: { seq: 1, cause: 'elicited' } });
    expect(intent.gaps.length).toBeGreaterThan(0);

    // Unconfirmable while anything that would change the build is open.
    const early = await post(`/api/intents/${intent.id}/confirm`, { seq: intent.head.seq });
    expect(early.statusCode).toBe(422);
    expect(early.json()).toMatchObject({ error: { code: 'INTENT_NOT_CONFIRMABLE', gaps: intent.gaps } });

    // Each answer round leaves fewer questions, so there are at most as many rounds as first questions.
    const maxRounds = intent.head.questions.length;
    for (let round = 0; intent.head.questions.length > 0; round += 1) {
      expect(round, 'elicitation kept asking').toBeLessThan(maxRounds);
      const answers = intent.head.questions.map((question) => ({ assumptionId: question.assumptionId, answer: 'Yes, assume that.' }));
      const answered = await post(`/api/intents/${intent.id}/answers`, { fromSeq: intent.head.seq, answers });
      expect(answered.statusCode, answered.body).toBe(200);
      intent = answered.json<IntentView>();
      expect(intent.head.cause).toBe('answered');
    }

    for (const example of intent.head.spec.examples.filter((candidate) => candidate.status === 'proposed')) {
      const reviewed = await post(`/api/intents/${intent.id}/examples/${example.id}`, { fromSeq: intent.head.seq, decision: 'accept' });
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      intent = reviewed.json<IntentView>();
      expect(intent.head.cause).toBe('example-reviewed');
    }
    expect(intent.gaps).toEqual([]);

    const confirmed = await post(`/api/intents/${intent.id}/confirm`, { seq: intent.head.seq });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json()).toMatchObject({ confirmedSeq: intent.head.seq });

    const versions = (await app.inject({ method: 'GET', url: `/api/intents/${intent.id}/versions` })).json<{ items: Array<{ seq: number; hash: string; cause: string }> }>();
    expect(versions.items.map((version) => version.seq)).toEqual(Array.from({ length: intent.head.seq }, (_, index) => index + 1));
    expect(versions.items[0]?.cause).toBe('elicited');
    expect(new Set(versions.items.map((version) => version.hash)).size).toBe(versions.items.length);
    const listed = (await app.inject({ method: 'GET', url: `/api/intents?workspaceId=${a.workspaceId}` })).json<{ items: IntentView[] }>();
    expect(listed.items.map((item) => item.id)).toEqual([intent.id]);
 
    // Plan the confirmed version: the plan is stored against it and read back as current.
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}/plan` })).json()).toEqual({ plan: null });
    const planned = await post(`/api/intents/${intent.id}/plan`, { seq: intent.head.seq });
    expect(planned.statusCode, planned.body).toBe(200);
    const plan = planned.json<IntentPlanView>();
    expect(plan).toMatchObject({ current: true, plan: { intentId: intent.id, intentSeq: intent.head.seq, intentHash: intent.head.hash } });
    expect(plan.plan.nodes.length).toBeGreaterThanOrEqual(1);
    expect(plan.plan.devCases.length + plan.plan.sealedCases.length).toBe(intent.head.spec.examples.length);
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}/plan` })).json()).toEqual({ plan });
  });

  it('refuses a change made from a stale version, and a review of an unknown example', async () => {
    const intent = (await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST })).json<IntentView>();
    const [example] = intent.head.spec.examples;
    if (!example) throw new Error('no example proposed');
    expect((await post(`/api/intents/${intent.id}/examples/${example.id}`, { fromSeq: 1, decision: 'reject' })).statusCode).toBe(200);

    const stale = await post(`/api/intents/${intent.id}/examples/${example.id}`, { fromSeq: 1, decision: 'accept' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'INTENT_CHANGED', headSeq: 2 } });
    expect((await post(`/api/intents/${intent.id}/confirm`, { seq: 1 })).statusCode).toBe(409);
    // Only a confirmed version can be planned, and refusing that costs no model call.
    const requestsSoFar = replay.requests.length;
    const unconfirmed = await post(`/api/intents/${intent.id}/plan`, { seq: 2 });
    expect(unconfirmed.statusCode).toBe(409);
    expect(unconfirmed.json()).toMatchObject({ error: { code: 'INTENT_NOT_CONFIRMED', confirmedSeq: null } });
    expect(replay.requests.length).toBe(requestsSoFar);
    expect((await post(`/api/intents/${intent.id}/examples/no-such-example`, { fromSeq: 2, decision: 'accept' })).statusCode).toBe(404);
    expect((await post(`/api/intents/${intent.id}/examples/${example.id}`, { fromSeq: 2, decision: 'correct' })).statusCode).toBe(422);
  });

  it('keeps intents inside their organization and lets only writers change them', async () => {
    const intent = (await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST })).json<IntentView>();
    const requestsSoFar = replay.requests.length;

    caller = testOrgContext(b.orgId, 'admin', b.userId);
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}/versions` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/intents?workspaceId=${a.workspaceId}` })).json()).toEqual({ items: [] });
    expect((await post(`/api/intents/${intent.id}/confirm`, { seq: 1 })).statusCode).toBe(404);
    expect((await post(`/api/intents/${intent.id}/plan`, { seq: 1 })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}/plan` })).statusCode).toBe(404);
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST })).statusCode).toBe(404);

    caller = testOrgContext(a.orgId, 'viewer', a.userId);
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}` })).statusCode).toBe(200);
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST })).statusCode).toBe(403);
    expect((await post(`/api/intents/${intent.id}/confirm`, { seq: 1 })).statusCode).toBe(403);
    expect((await post(`/api/intents/${intent.id}/plan`, { seq: 1 })).statusCode).toBe(403);

    caller = undefined;
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}` })).statusCode).toBe(401);
    // None of the refused calls reached Claude.
    expect(replay.requests.length).toBe(requestsSoFar);
  });

  it('marks a plan out of date once a later version is confirmed, and refuses a plan for another version', () => {
    const repo = new IntentRepo(db);
    const spec = (goal: string) => IntentSpecSchema.parse({ goal, budget: { maxCostUsdPerRun: 0.01 } });
    const version = (goal: string) => ({ hash: hashIntentSpec(spec(goal)), spec: spec(goal), restatement: goal, questions: [], cause: 'answered' as const, createdBy: a.userId, createdAt: '2026-12-11T00:00:00.000Z' });
    const id = '00000000-0000-4000-8000-000000000001';
    repo.create({ id, orgId: a.orgId, workspaceId: a.workspaceId, request: 'r', createdBy: a.userId, createdAt: '2026-12-11T00:00:00.000Z' }, version('first'));
    repo.confirm(id, a.orgId, 1, '2026-12-11T00:00:00.000Z');
    const plan = {
      intentId: id, intentSeq: 1, intentHash: hashIntentSpec(spec('first')),
      nodes: [{ id: 'one', name: 'One', description: '', goal: 'g', suggestedPrompt: 'p' }],
      edges: [], splitReasons: {}, devCases: [], sealedCases: [], grantRequests: [],
    };
    // A plan must match the stored version's hash and belong to the caller's organization.
    expect(() => repo.savePlan(a.orgId, { ...plan, intentHash: 'b'.repeat(64) }, a.userId, '2026-12-11T00:00:00.000Z')).toThrow();
    expect(() => repo.savePlan(b.orgId, plan, a.userId, '2026-12-11T00:00:00.000Z')).toThrow();
    repo.savePlan(a.orgId, plan, a.userId, '2026-12-11T00:00:00.000Z');
    expect(repo.latestPlanInOrg(id, b.orgId)).toBeNull();

    const service = new IntentService({
      repo,
      elicitor: { elicit: () => { throw new Error('not called'); }, refine: () => { throw new Error('not called'); } },
      planner: { plan: () => { throw new Error('not called'); } },
      workspaceInOrg: () => true,
    });
    expect(service.latestPlan(a.orgId, id)?.current).toBe(true);
    repo.appendVersion(id, a.orgId, 1, version('second'));
    repo.confirm(id, a.orgId, 2, '2026-12-11T00:00:01.000Z');
    expect(service.latestPlan(a.orgId, id)).toMatchObject({ current: false, plan: { intentSeq: 1 } });
    return expect(service.plan(a.orgId, id, a.userId, 1)).rejects.toMatchObject({ name: 'IntentNotConfirmedError', confirmedSeq: 2 });
  });

  it('validates requests before calling a model', async () => {
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: '  ' })).statusCode).toBe(422);
    expect((await post('/api/intents', { workspaceId: 'not-a-uuid', request: REQUEST })).statusCode).toBe(422);
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST, extra: 1 })).statusCode).toBe(422);
    expect(replay.requests).toHaveLength(0);
  });
});
