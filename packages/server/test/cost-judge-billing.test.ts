import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { EVAL_JUDGE_CAPABILITY } from '../src/routes/eval.js';
import { SseHub } from '../src/sse/hub.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

const ORG = 'org-1';

/**
 * Every judge the production code builds for itself reaches this endpoint,
 * so `replay.requests` shows whether a billable call was made.
 */
let replay: ClaudeReplay;
beforeEach(async () => {
  replay = await startClaude('cost-judge-billing');
});
afterEach(async () => {
  await replay.close();
});

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

/** Claude through the replay endpoint; the key is a placeholder the endpoint ignores. */
const liveConfig = () => buildTestConfig({
  defaultProvider: 'anthropic',
  defaultModel: CLAUDE_MODEL_ID,
  baseUrls: { anthropic: replay.url },
  credentials: { anthropicApiKey: 'replayed' },
});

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

    expect(replay.requests).toHaveLength(0);
  });

  it('refuses billable judge calls from the evaluator adapter and the suite runner', async () => {
    await new StrandsEvaluatorAdapter(liveConfig(), 'correctness').score(input).catch(() => undefined);
    await new EvalSuiteRunner(liveConfig())
      .run(buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: ['correctness', 'coherence'], passThreshold: 0.5 } }), input)
      .catch(() => undefined);

    expect(replay.requests).toHaveLength(0);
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
    startReleaseRuns: (data) => data.datasetIds.map((datasetId): EvalRun => ({
      id: 'run-1', releaseId: data.releaseId, datasetId, source: 'release', scorer: data.scorer,
      score: 0, passed: 0, failed: 0, total: 0, status: 'running', startedAt: '', finishedAt: null, startedBy: data.startedBy, error: null,
    })),
    // The run is still running when it is scored, so its end is recorded.
    updateRun: (id, data) => ({
      id, releaseId: release.id, datasetId: 'ds-1', source: 'release', scorer: 'deterministic', startedAt: '', finishedAt: '', startedBy: null, error: null, ...data,
    }),
    addResult: () => undefined,
    endRuns: () => [],
    heartbeatRuns: () => true,
  };
  const executor = {
    execute: async (hash: string): Promise<ExecutionTrace> => ({
      executionId: 'e', manifestHash: hash, status: 'completed', startedAt: '', endedAt: '', totalCost: 0, totalLatencyMs: 0, totalTokens: 0,
      nodeResults: { a: { nodeId: 'a', status: 'completed', output: 'an answer', latencyMs: 0, costUsd: 0, totalTokens: 0, error: '' } },
    }),
  };

  it('makes no judge model call through an evaluation agent that has no spend gate', async () => {
    const runner = new ReleaseEvaluationRunner(store, () => new EvaluationAgent(liveConfig()), executor);

    const outcome = await runner.run(release.id, ORG);

    expect(replay.requests).toHaveLength(0);
    expect(outcome).toMatchObject({ kind: 'completed', runs: [{ passed: 0, failed: 1 }] });
  });
  it("bills each judge call to the release's organization through the shared gate", async () => {
    const limits = caps(1);
    const gate = new SpendGate(limits);
    const judges = new EvaluationAgent(liveConfig());
    const runner = new ReleaseEvaluationRunner(store, (organizationId, onSpent) => judges.billedTo(gate, { orgId: organizationId, capabilityId: EVAL_JUDGE_CAPABILITY }, onSpent), executor);

    const outcome = await runner.run(release.id, ORG);

    expect(outcome).toMatchObject({ kind: 'completed', runs: [{ total: 1 }] });
    expect(replay.requests.length).toBeGreaterThan(0);
    const judged = limits.ledger.todayUsed(ORG, EVAL_JUDGE_CAPABILITY);
    expect(judged).toBeGreaterThan(0);
    expect(limits.ledger.todayUsed('org-2')).toBe(0);
    // The executions spent nothing, so the evaluation's cost is its judges' spend, as the ledger booked it.
    expect(outcome).toMatchObject({ costUsd: expect.closeTo(judged, 9) });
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
    const datasetRepo = {
      findByIdInOrg: () => ({ id: 'ds' }),
      findCasesInOrg: () => [{ id: 'c1', seq: 1, inputs: '{}', expected: '"an answer"' }],
    };
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: 0.5 } });

    await evolver(new SpendGate(spentCaps()), { evaluationAgent: new EvaluationAgent(liveConfig(), () => claudeModel(replay)), datasetRepo }).evolve('h', manifest, evolveOptions);

    expect(replay.requests).toHaveLength(0);
  });

  it('makes no goal judge call once the org cap is spent', async () => {
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.5 } });

    await evolver(new SpendGate(spentCaps())).evolve('h', manifest, evolveOptions);

    expect(replay.requests).toHaveLength(0);
  });

  it("books goal judge spend to the run's organization", async () => {
    const open = caps(1);
    const manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.5 } });

    await evolver(new SpendGate(open)).evolve('h', manifest, evolveOptions);

    expect(replay.requests.length).toBeGreaterThan(0);
    expect(open.ledger.todayUsed(ORG, GOAL_EVOLVER_CAPABILITY)).toBeGreaterThan(0);
  });
});
