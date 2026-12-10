import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CostCapExceededError, SpendGate, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { IdeaPlannerAgent } from '../src/agents/planner/index.js';
import { ReasoningCompiler } from '../src/agents/compiler/compiler.js';
import { registerCompilerRoutes } from '../src/routes/compiler.js';
import { registerIdeaRoutes } from '../src/routes/idea.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { testOrgContext } from './helpers/org-context.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { KnowledgeCuratorAgent } from '../src/agents/knowledge/curator.js';
import { GoalBasedEvolutionAgent } from '../src/agents/evolution/goal-evolver.js';
import type { ExecutionTrace, ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import type { CasStore } from '@promptsheon/shared';
import { SseHub } from '../src/sse/hub.js';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import { registerEvalRoutes } from '../src/routes/eval.js';
import type { EvalRepo } from '../src/repos/eval.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';
import { buildTestConfig } from './helpers/config.js';
import { ScriptedModel, structuredOutputTurn, textTurn } from './helpers/scripted-model.js';

const ORG = 'org-1';
const MODEL = 'claude-haiku-5-5';
const liveConfig = () => buildTestConfig({ defaultProvider: 'anthropic', defaultModel: MODEL });

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

/** Caps whose organization budget is already spent, so any billable call is refused. */
function spentCaps(): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  const caps: CostLimitConfig = { perInvocationUsd: 1, orgDailyUsd: 0.01, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
  caps.ledger.record(ORG, 'other', 0.01);
  return caps;
}

function openCaps(): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
}

describe('planner spend', () => {
  it('makes no model call once the org cap is spent', async () => {
    const model = new ScriptedModel([structuredOutputTurn({}), textTurn('unused')], MODEL);
    const planner = new IdeaPlannerAgent(liveConfig(), { modelFactory: () => model, spend: new SpendGate(spentCaps()) });

    await expect(planner.plan({ idea: 'summarise tickets' }, { organizationId: ORG })).rejects.toBeInstanceOf(CostCapExceededError);
    expect(model.calls).toHaveLength(0);
  });

  it('refuses to bill a plan without an organization', async () => {
    const model = new ScriptedModel([textTurn('unused')], MODEL);
    const planner = new IdeaPlannerAgent(liveConfig(), { modelFactory: () => model, spend: new SpendGate(openCaps()) });

    await expect(planner.plan({ idea: 'summarise tickets' })).rejects.toBeInstanceOf(CostCapExceededError);
    expect(model.calls).toHaveLength(0);
  });
});

function withOrg(app: FastifyInstance): void {
  app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext(ORG); });
}

describe('compiler spend', () => {
  const reply = JSON.stringify({ systemPrompt: 'Compiled.' });
  const turn = () => textTurn(reply, { inputTokens: 1000, outputTokens: 100 });

  it('makes no model call once the org cap is spent', async () => {
    const model = new ScriptedModel([turn()], MODEL);
    const compiler = new ReasoningCompiler(liveConfig(), { modelFactory: () => model, spend: new SpendGate(spentCaps()) });

    await expect(compiler.compile(buildLeafManifest(), { organizationId: ORG })).rejects.toBeInstanceOf(CostCapExceededError);
    await expect(compiler.decompile(buildLeafManifest(), { organizationId: ORG })).rejects.toBeInstanceOf(CostCapExceededError);
    expect(model.calls).toHaveLength(0);
  });

  it("books the reported usage to the caller's organization", async () => {
    const caps = openCaps();
    const compiler = new ReasoningCompiler(liveConfig(), { modelFactory: () => new ScriptedModel([turn()], MODEL), spend: new SpendGate(caps) });

    await compiler.compile(buildLeafManifest(), { organizationId: ORG });

    expect(caps.ledger.todayUsed(ORG, 'compiler')).toBeGreaterThan(0);
  });
});

describe('planner and compiler routes under a spent cap', () => {
  it('answers 402 from the idea planner', async () => {
    const model = new ScriptedModel([textTurn('unused')], MODEL);
    const app = Fastify();
    withOrg(app);
    registerIdeaRoutes(app, { planner: new IdeaPlannerAgent(liveConfig(), { modelFactory: () => model, spend: new SpendGate(spentCaps()) }) });

    const response = await app.inject({ method: 'POST', url: '/api/ideas/plan', payload: { idea: 'summarise tickets' } });

    expect(response.statusCode).toBe(402);
    expect(response.json()).toMatchObject({ error: { code: 'COST_CAP_EXCEEDED' } });
    expect(model.calls).toHaveLength(0);
    await app.close();
  });

  it('answers 402 from the compiler', async () => {
    const model = new ScriptedModel([textTurn('unused')], MODEL);
    const app = Fastify();
    withOrg(app);
    registerCompilerRoutes(app, new ReasoningCompiler(liveConfig(), { modelFactory: () => model, spend: new SpendGate(spentCaps()) }));

    const response = await app.inject({ method: 'POST', url: '/api/compiler/decompile', payload: { manifest: buildLeafManifest() } });

    expect(response.statusCode).toBe(402);
    expect(model.calls).toHaveLength(0);
    await app.close();
  });
});

describe('knowledge curator spend', () => {
  it('makes no model call once the org cap is spent', async () => {
    const db = buildTestDb();
    openDbs.push(db);
    const knowledge = new KnowledgeService({ repo: new KnowledgeRepo(db) });
    const model = new ScriptedModel([structuredOutputTurn({ concepts: [] })], MODEL);
    const curator = new KnowledgeCuratorAgent(liveConfig(), { knowledge, modelFactory: () => model, spend: new SpendGate(spentCaps()) });

    await expect(curator.curate(ORG, { title: 'Policy', text: '# Refunds\n\nWithin 17 days.' })).rejects.toBeInstanceOf(CostCapExceededError);
    expect(model.calls).toHaveLength(0);
  });
});

describe('goal-evolver reviser spend', () => {
  /** Scores every candidate as a failure, so the evolver always asks the reviser. */
  const failingExecutor = {
    execute: async (hash: string): Promise<ExecutionTrace> => ({
      executionId: 'e', manifestHash: hash, status: 'completed', startedAt: '', endedAt: '', totalCost: 0, totalLatencyMs: 0, totalTokens: 0,
      nodeResults: { a: { nodeId: 'a', status: 'failed', output: '', latencyMs: 0, costUsd: 0, totalTokens: 0, error: 'weak' } },
    }),
  };

  it('makes no reviser call once the org cap is spent', async () => {
    const hub = new SseHub();
    const reviser = new ScriptedModel([structuredOutputTurn({ revisedSubManifest: { systemPrompt: 'v2' }, changes: ['x'], reasoning: 'y' })], MODEL);
    const evolver = new GoalBasedEvolutionAgent({
      config: liveConfig(),
      hub,
      executor: failingExecutor as unknown as ManifestGraphExecutor,
      cas: { writeObject: async () => 'cas-hash' } as unknown as CasStore,
      reviserModel: reviser,
      spend: new SpendGate(spentCaps()),
    });
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: [], passThreshold: 0.99 } });

    const result = await evolver.evolve('h', manifest, { maxIterations: 2, cooldownMs: 0, costBudget: 100, organizationId: ORG });

    expect(reviser.calls).toHaveLength(0);
    expect(JSON.stringify(result)).toContain('cost caps');
    hub.destroy();
  });
});

describe('eval route judge spend', () => {
  it('answers 402 without calling the judge once the org cap is spent', async () => {
    const judge = new ScriptedModel([textTurn('{"score": 1, "passed": true, "reasoning": "ok"}')], MODEL);
    const app = Fastify();
    withOrg(app);
    registerEvalRoutes(app, {} as EvalRepo, new EvaluationAgent(liveConfig(), () => judge), undefined, undefined, new SpendGate(spentCaps()));

    const response = await app.inject({ method: 'POST', url: '/api/eval/score', payload: { actual: 'a', expected: 'b' } });

    expect(response.statusCode).toBe(402);
    expect(response.json()).toMatchObject({ error: { code: 'COST_CAP_EXCEEDED' } });
    expect(judge.calls).toHaveLength(0);
    await app.close();
  });
});
