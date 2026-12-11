import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerIntentRoutes } from '../src/routes/intent.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { IntentService, type IntentView } from '../src/application/intent-service.js';
import { ELICITATION_MAX_OUTPUT_TOKENS, IntentElicitationAgent } from '../src/agents/intent/elicitation.js';
import { IntentRepo } from '../src/repos/intent.js';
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
    const service = new IntentService({
      repo: new IntentRepo(db),
      elicitor: new IntentElicitationAgent(buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID }), {
        modelFactory: () => claudeModel(replay, ELICITATION_MAX_OUTPUT_TOKENS),
        spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 2, capabilityDailyUsd: 2, ledger: new SqliteCostLedger(db) }),
      }),
      workspaceInOrg: (workspaceId, organizationId) => workspaces.findByIdInOrg(workspaceId, organizationId) !== null,
    });
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerIntentRoutes(app, service);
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
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST })).statusCode).toBe(404);

    caller = testOrgContext(a.orgId, 'viewer', a.userId);
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}` })).statusCode).toBe(200);
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST })).statusCode).toBe(403);
    expect((await post(`/api/intents/${intent.id}/confirm`, { seq: 1 })).statusCode).toBe(403);

    caller = undefined;
    expect((await app.inject({ method: 'GET', url: `/api/intents/${intent.id}` })).statusCode).toBe(401);
    // None of the refused calls reached Claude.
    expect(replay.requests.length).toBe(requestsSoFar);
  });

  it('validates requests before calling a model', async () => {
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: '  ' })).statusCode).toBe(422);
    expect((await post('/api/intents', { workspaceId: 'not-a-uuid', request: REQUEST })).statusCode).toBe(422);
    expect((await post('/api/intents', { workspaceId: a.workspaceId, request: REQUEST, extra: 1 })).statusCode).toBe(422);
    expect(replay.requests).toHaveLength(0);
  });
});
