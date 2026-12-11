import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
import { productionToolPolicy } from './helpers/executor-harness.js';

const ORG = 'org-1';
const liveConfig = () => buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

// Every agent here runs the production Anthropic model against recorded Claude
// exchanges; a refused call must never reach the endpoint at all.
let replay: ClaudeReplay;
beforeAll(async () => { replay = await startClaude('cost-agents'); });
afterAll(async () => { await replay.close(); });

/** Asserts that `run` made no request to the Claude endpoint. */
async function withoutModelCalls(run: () => Promise<void>): Promise<void> {
  const before = replay.requests.length;
  await run();
  expect(replay.requests).toHaveLength(before);
}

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
    const planner = new IdeaPlannerAgent(liveConfig(), { modelFactory: () => claudeModel(replay), spend: new SpendGate(spentCaps()) });

    await withoutModelCalls(async () => {
      await expect(planner.plan({ idea: 'summarise tickets' }, { organizationId: ORG })).rejects.toBeInstanceOf(CostCapExceededError);
    });
  });

  it('refuses to bill a plan without an organization', async () => {
    const planner = new IdeaPlannerAgent(liveConfig(), { modelFactory: () => claudeModel(replay), spend: new SpendGate(openCaps()) });

    await withoutModelCalls(async () => {
      await expect(planner.plan({ idea: 'summarise tickets' })).rejects.toBeInstanceOf(CostCapExceededError);
    });
  });
});

function withOrg(app: FastifyInstance): void {
  app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext(ORG); });
}

/** A prompt worth compiling, so real Claude answers with the compiler's JSON protocol. */
const compilable = () => buildLeafManifest({ prompt: { systemPrompt: 'You summarise customer support tickets in one sentence.', userTemplate: '{{input}}' } });

describe('compiler spend', () => {
  it('makes no model call once the org cap is spent', async () => {
    const compiler = new ReasoningCompiler(liveConfig(), { modelFactory: () => claudeModel(replay), spend: new SpendGate(spentCaps()) });

    await withoutModelCalls(async () => {
      await expect(compiler.compile(compilable(), { organizationId: ORG })).rejects.toBeInstanceOf(CostCapExceededError);
      await expect(compiler.decompile(compilable(), { organizationId: ORG })).rejects.toBeInstanceOf(CostCapExceededError);
    });
  });

  it("books the reported usage to the caller's organization", async () => {
    const caps = openCaps();
    const compiler = new ReasoningCompiler(liveConfig(), { modelFactory: () => claudeModel(replay), spend: new SpendGate(caps) });

    const compiled = await compiler.compile(compilable(), { organizationId: ORG });

    expect(compiled.prompt.systemPrompt.length).toBeGreaterThan(0);
    expect(caps.ledger.todayUsed(ORG, 'compiler')).toBeGreaterThan(0);
    // The prompt-token split of the call is booked too, for the prompt-cache report.
    const [usage] = (caps.ledger as SqliteCostLedger).cacheUsage(ORG, 60_000);
    expect(usage).toMatchObject({ capabilityId: 'compiler', calls: 1 });
    expect(usage?.promptTokens).toBeGreaterThan(0);
  });
});

describe('planner and compiler routes under a spent cap', () => {
  it('answers 402 from the idea planner', async () => {
    const app = Fastify();
    withOrg(app);
    registerIdeaRoutes(app, { planner: new IdeaPlannerAgent(liveConfig(), { modelFactory: () => claudeModel(replay), spend: new SpendGate(spentCaps()) }) });

    await withoutModelCalls(async () => {
      const response = await app.inject({ method: 'POST', url: '/api/ideas/plan', payload: { idea: 'summarise tickets' } });
      expect(response.statusCode).toBe(402);
      expect(response.json()).toMatchObject({ error: { code: 'COST_CAP_EXCEEDED' } });
    });
    await app.close();
  });

  it('answers 402 from the compiler', async () => {
    const app = Fastify();
    withOrg(app);
    registerCompilerRoutes(app, new ReasoningCompiler(liveConfig(), { modelFactory: () => claudeModel(replay), spend: new SpendGate(spentCaps()) }));

    await withoutModelCalls(async () => {
      const response = await app.inject({ method: 'POST', url: '/api/compiler/decompile', payload: { manifest: compilable() } });
      expect(response.statusCode).toBe(402);
    });
    await app.close();
  });
});

describe('knowledge curator spend', () => {
  it('makes no model call once the org cap is spent', async () => {
    const db = buildTestDb();
    openDbs.push(db);
    const knowledge = new KnowledgeService({ repo: new KnowledgeRepo(db) });
    const curator = new KnowledgeCuratorAgent(liveConfig(), { toolPolicy: productionToolPolicy(), knowledge, modelFactory: () => claudeModel(replay), spend: new SpendGate(spentCaps()) });

    await withoutModelCalls(async () => {
      await expect(curator.curate(ORG, { title: 'Policy', text: '# Refunds\n\nWithin 17 days.' })).rejects.toBeInstanceOf(CostCapExceededError);
    });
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
    const evolver = new GoalBasedEvolutionAgent({
      config: liveConfig(),
      hub,
      executor: failingExecutor as unknown as ManifestGraphExecutor,
      cas: { writeObject: async () => 'cas-hash' } as unknown as CasStore,
      reviserModel: claudeModel(replay),
      spend: new SpendGate(spentCaps()),
    });
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: [], passThreshold: 0.99 } });

    await withoutModelCalls(async () => {
      const result = await evolver.evolve('h', manifest, { maxIterations: 2, cooldownMs: 0, costBudget: 100, organizationId: ORG });
      expect(JSON.stringify(result)).toContain('cost caps');
    });
    hub.destroy();
  });
});

describe('eval route judge spend', () => {
  it('answers 402 without calling the judge once the org cap is spent', async () => {
    const app = Fastify();
    withOrg(app);
    registerEvalRoutes(app, {} as EvalRepo, new EvaluationAgent(liveConfig(), () => claudeModel(replay)), undefined, undefined, new SpendGate(spentCaps()));

    await withoutModelCalls(async () => {
      const response = await app.inject({ method: 'POST', url: '/api/eval/score', payload: { actual: 'a', expected: 'b' } });
      expect(response.statusCode).toBe(402);
      expect(response.json()).toMatchObject({ error: { code: 'COST_CAP_EXCEEDED' } });
    });
    await app.close();
  });
});
