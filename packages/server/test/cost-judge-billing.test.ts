import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { CasStore, DatasetCase, EvalRun, Release } from '@promptsheon/shared';
import { SpendGate, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import { StrandsEvaluatorAdapter } from '../src/agents/evaluation/evaluator-adapter.js';
import { EvalSuiteRunner } from '../src/agents/evaluation/suite-runner.js';
import { GOAL_EVOLVER_CAPABILITY, GoalBasedEvolutionAgent } from '../src/agents/evolution/goal-evolver.js';
import type { ExecutionTrace, ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import { ReleaseEvaluationRunner, type ReleaseEvaluationStore } from '../src/application/release-evaluation-runner.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { SseHub } from '../src/sse/hub.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { ScriptedModel, textTurn } from './helpers/scripted-model.js';

const ORG = 'org-1';
const MODEL = 'claude-haiku-5-5';
const VERDICT = '{"score": 1, "passed": true, "reasoning": "ok"}';

/** The model every un-injected judge is built on, so a test can see whether a call reached it. */
const provider = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock('../src/agents/model.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/agents/model.js')>();
  return { ...original, createModel: () => provider.model };
});

let judge: ScriptedModel;
beforeEach(() => {
  judge = new ScriptedModel(Array.from({ length: 8 }, () => textTurn(VERDICT, { inputTokens: 100, outputTokens: 20 })), MODEL);
  provider.model = judge;
});

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

const liveConfig = () => buildTestConfig({ defaultProvider: 'anthropic', defaultModel: MODEL });

function caps(orgDailyUsd: number): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd: 1, orgDailyUsd, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
}

/** Caps whose organization budget is already spent. */
function spentCaps(): CostLimitConfig {
  const spent = caps(0.01);
  spent.ledger.record(ORG, 'other', 0.01);
  return spent;
}

const input = { actual: 'an answer', expected: 'an answer', inputs: {} };

describe('judges built without a spend gate', () => {
  it('refuses billable judge calls from an unbilled evaluation agent', async () => {
    const agent = new EvaluationAgent(liveConfig());

    await agent.evaluate(input, 'correctness').catch(() => undefined);

    expect(judge.calls).toHaveLength(0);
  });

  it('refuses billable judge calls from the evaluator adapter and the suite runner', async () => {
    await new StrandsEvaluatorAdapter(liveConfig(), 'correctness').score(input).catch(() => undefined);
    await new EvalSuiteRunner(liveConfig())
      .run(buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: ['correctness', 'coherence'], passThreshold: 0.5 } }), input)
      .catch(() => undefined);

    expect(judge.calls).toHaveLength(0);
  });
});

describe('scheduled release evaluation', () => {
  const release: Release = {
    id: 'rel-1',
    capabilityId: 'cap-1',
    capabilityVersion: 1,
    capabilityVersionId: null,
    manifest: JSON.stringify(buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.5 } })),
    environment: 'prod',
    status: 'active',
    approvedBy: 'u',
    replacesReleaseId: null,
    createdAt: '',
    createdBy: 'u',
    activatedAt: null,
    canaryPercent: 0,
  };
  const testCase = { id: 'c1', seq: 1, datasetId: 'ds-1', inputs: '{}', expected: '"an answer"' } as DatasetCase;
  const store: ReleaseEvaluationStore = {
    findReleaseInOrg: () => release,
    findDatasetsForCapabilityInOrg: () => [{ id: 'ds-1' } as never],
    findCases: () => [testCase],
    createRun: (data) => ({ id: 'run-1', ...data, score: 0, passed: 0, failed: 0, total: 0, status: 'running', startedAt: '', finishedAt: null }) as EvalRun,
    updateRun: () => null,
    addResult: () => undefined,
  };
  const executor = {
    execute: async (hash: string): Promise<ExecutionTrace> => ({
      executionId: 'e', manifestHash: hash, status: 'completed', startedAt: '', endedAt: '', totalCost: 0, totalLatencyMs: 0, totalTokens: 0,
      nodeResults: { a: { nodeId: 'a', status: 'completed', output: 'an answer', latencyMs: 0, costUsd: 0, totalTokens: 0, error: '' } },
    }),
  };

  it('makes no judge model call through an evaluation agent that has no spend gate', async () => {
    const runner = new ReleaseEvaluationRunner(store, new EvaluationAgent(liveConfig()), executor);

    const outcome = await runner.run(release.id, ORG);

    expect(judge.calls).toHaveLength(0);
    expect(outcome).toMatchObject({ kind: 'completed', runs: [{ passed: 0, failed: 1 }] });
  });
});

describe('goal-evolver judges', () => {
  const answeringExecutor = {
    execute: async (hash: string): Promise<ExecutionTrace> => ({
      executionId: 'e', manifestHash: hash, status: 'completed', startedAt: '', endedAt: '', totalCost: 0, totalLatencyMs: 0, totalTokens: 0,
      nodeResults: { a: { nodeId: 'a', status: 'completed', output: 'an answer', latencyMs: 0, costUsd: 0, totalTokens: 0, error: '' } },
    }),
  };
  const cas = { writeObject: async () => 'cas-hash' } as unknown as CasStore;

  function evolver(spend: SpendGate, extra: { evaluationAgent?: EvaluationAgent; datasetRepo?: unknown } = {}): GoalBasedEvolutionAgent {
    return new GoalBasedEvolutionAgent({
      config: liveConfig(),
      hub,
      executor: answeringExecutor as unknown as ManifestGraphExecutor,
      cas,
      spend,
      ...(extra.evaluationAgent ? { evaluationAgent: extra.evaluationAgent } : {}),
      ...(extra.datasetRepo ? { datasetRepo: extra.datasetRepo as never } : {}),
    });
  }

  let hub: SseHub;
  beforeEach(() => { hub = new SseHub(); });
  afterEach(() => hub.destroy());

  const evolveOptions = { maxIterations: 1, cooldownMs: 0, costBudget: 100, organizationId: ORG };

  it('makes no dataset judge call once the org cap is spent', async () => {
    const injected = new ScriptedModel([textTurn(VERDICT)], MODEL);
    const datasetRepo = {
      findByIdInOrg: () => ({ id: 'ds' }),
      findCasesInOrg: () => [{ id: 'c1', seq: 1, inputs: '{}', expected: '"an answer"' }],
    };
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: 0.5 } });

    await evolver(new SpendGate(spentCaps()), { evaluationAgent: new EvaluationAgent(liveConfig(), () => injected), datasetRepo }).evolve('h', manifest, evolveOptions);

    expect(injected.calls).toHaveLength(0);
  });

  it('makes no goal judge call once the org cap is spent', async () => {
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.5 } });

    await evolver(new SpendGate(spentCaps())).evolve('h', manifest, evolveOptions);

    expect(judge.calls).toHaveLength(0);
  });

  it("books goal judge spend to the run's organization", async () => {
    const open = caps(1);
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.5 } });

    await evolver(new SpendGate(open)).evolve('h', manifest, evolveOptions);

    expect(judge.calls.length).toBeGreaterThan(0);
    expect(open.ledger.todayUsed(ORG, GOAL_EVOLVER_CAPABILITY)).toBeGreaterThan(0);
  });
});
