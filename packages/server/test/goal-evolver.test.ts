import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { AppConfig, Manifest } from '@promptsheon/shared';
import { GoalBasedEvolutionAgent, EvolutionCapacityError, EvolutionInProgressError } from '../src/agents/evolution/goal-evolver.js';
import type { EvolutionResult } from '../src/agents/evolution/goal-evolver.js';
import { splitCases } from '../src/agents/evolution/holdout.js';
import type { ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import type { ExecutionTrace } from '../src/agents/executor/executor.js';
import { GoalEvolutionRepo } from '../src/repos/goal-evolution.js';
import { MutationProposalRepo } from '../src/repos/mutation-proposal.js';
import { SseHub } from '../src/sse/hub.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, buildManifest, buildSubCapability } from './helpers/manifest.js';
import { ScriptedModel, errorTurn, structuredOutputTurn } from './helpers/scripted-model.js';

function manifestWithPrompt(prompt: string, overrides: Partial<Manifest> = {}): Manifest {
  const node = (id: string) => buildSubCapability(id, {
    manifest: buildLeafManifest({ id: `${id}-manifest`, prompt: { systemPrompt: prompt, userTemplate: '{{input}}' } }),
  });
  return buildManifest([node('a'), node('b')], [], { evaluation: { datasets: [], scorers: [], passThreshold: 0.7 }, ...overrides });
}

/** Executes by echoing node `a`'s system prompt, so scoring can key off the prompt. */
class FakeExecutor {
  calls: Array<{ hash: string; executionId: string; inputs: Record<string, unknown>; organizationId?: string }> = [];
  costPerCall = 0;
  delayMs = 0;
  nodeStatus: 'completed' | 'failed' = 'failed';

  async execute(hash: string, manifest: Manifest, options: { executionId: string; inputs: Record<string, unknown>; organizationId?: string }): Promise<ExecutionTrace> {
    this.calls.push({ hash, executionId: options.executionId, inputs: options.inputs, ...(options.organizationId ? { organizationId: options.organizationId } : {}) });
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const output = manifest.nodes[0]?.manifest.prompt.systemPrompt ?? '';
    return {
      executionId: options.executionId,
      manifestHash: hash,
      status: 'completed',
      startedAt: '2026-01-01T00:00:00Z',
      endedAt: '2026-01-01T00:00:01Z',
      nodeResults: {
        a: { nodeId: 'a', status: this.nodeStatus, output, latencyMs: 100, costUsd: this.costPerCall, totalTokens: 10, error: this.nodeStatus === 'failed' ? 'weak' : '' },
      },
      totalCost: this.costPerCall,
      totalLatencyMs: 100,
      totalTokens: 10,
    };
  }
}

class FakeCas {
  writes = 0;
  async writeObject(): Promise<string> {
    this.writes += 1;
    return `cas-hash-${this.writes}`;
  }
}

interface DatasetCase { id: string; inputs: string; expected: string }

function makeCases(count: number): DatasetCase[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `case-${index + 1}`,
    inputs: JSON.stringify({ question: `marker-case-${index + 1}` }),
    expected: JSON.stringify('answer'),
  }));
}

/** Evaluation agent whose score is a function of the evaluated prompt and case. */
function scriptedEvaluator(score: (prompt: string, caseId: string) => number, scorers: string[] = ['correctness']) {
  const evaluated: Array<{ prompt: string; caseId: string }> = [];
  return {
    evaluated,
    agent: {
      listEvaluators: () => scorers,
      evaluate: async (input: { actual: string; context?: Record<string, unknown> }) => {
        const caseId = String(input.context?.['datasetCaseId']);
        evaluated.push({ prompt: input.actual, caseId });
        return { score: score(input.actual, caseId), passed: true, reasoning: 'scripted' };
      },
    },
  };
}

function datasetRepo(cases: DatasetCase[]) {
  return { findByIdInOrg: () => ({ id: 'ds' }), findCasesInOrg: () => cases };
}

function revision(systemPrompt: string) {
  return structuredOutputTurn({ revisedSubManifest: { systemPrompt }, changes: ['edited'], reasoning: 'because' });
}

/** Config for the real reviser path: a priced provider/model, with the model injected. */
function liveConfig(): AppConfig {
  return buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });
}

describe('GoalBasedEvolutionAgent', () => {
  let hub: SseHub;
  let executor: FakeExecutor;
  let db: Database.Database;

  beforeEach(() => {
    hub = new SseHub();
    executor = new FakeExecutor();
    db = buildTestDb();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'O', 'o', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
  });

  afterEach(() => {
    hub.destroy();
    db.close();
  });

  function build(deps: Partial<ConstructorParameters<typeof GoalBasedEvolutionAgent>[0]> = {}): GoalBasedEvolutionAgent {
    return new GoalBasedEvolutionAgent({
      config: buildTestConfig(),
      hub,
      executor: executor as unknown as ManifestGraphExecutor,
      cas: new FakeCas() as never,
      ...deps,
    });
  }

  const opts = { maxIterations: 3, cooldownMs: 0, costBudget: 100 };

  describe('validation and scoring', () => {
    it('returns immediately when the DAG is invalid', async () => {
      const result = await build().evolve('h', buildManifest([], [{ from: 'x', to: 'y', mapping: {} }]), opts);
      expect(result.passed).toBe(false);
      expect(result.error).toContain('invalid DAG');
      expect(result.iterations).toBe(0);
    });

    it('fails closed when the scorer is unavailable', async () => {
      const config = buildTestConfig();
      const agent = build({ config });
      executor.nodeStatus = 'completed';
      // Judges are built per scoring call, so an unbuildable provider set
      // after construction stands in for a judge outage.
      config.llm.defaultProvider = 'unavailable-provider' as AppConfig['llm']['defaultProvider'];
      const result = await agent.evolve('h', manifestWithPrompt('p'), opts);
      expect(result.passed).toBe(false);
      expect(result.iterations).toBe(0);
      expect(result.error).toMatch(/^scoring unavailable: unsupported LLM provider/);
    });

    it('fails closed when one of several declared scorers cannot run', async () => {
      const config = buildTestConfig();
      const agent = build({ config });
      executor.nodeStatus = 'completed';
      config.llm.defaultProvider = 'unavailable-provider' as AppConfig['llm']['defaultProvider'];
      const manifest = manifestWithPrompt('p', { evaluation: { datasets: [], scorers: ['helpfulness', 'coherence'], passThreshold: 0.5 } });
      const result = await agent.evolve('h', manifest, opts);
      expect(result.passed).toBe(false);
      expect(result.iterations).toBe(0);
      expect(result.error).toMatch(/^scoring unavailable: .*evaluator error/);
    });

    it('passes on the baseline and persists the real cost and history', async () => {
      executor.nodeStatus = 'completed';
      executor.costPerCall = 0.25;
      const repo = new GoalEvolutionRepo(db);
      const agent = build({ goalEvolutionRepo: repo });
      const result = await agent.evolve('h', manifestWithPrompt('p', { evaluation: { datasets: [], scorers: [], passThreshold: 0.5 } }), { ...opts, organizationId: 'org-1' });

      expect(result).toMatchObject({ passed: true, iterations: 1, manifestHash: 'h', totalCost: 0.25 });
      expect(repo.findByManifestHash('org-2', 'h')).toBeNull();
      expect(agent.getState('h', 'org-2')).toBeUndefined();
      expect(agent.listSummaries('org-2')).toEqual([]);
      const saved = repo.findByManifestHash('org-1', 'h')?.state;
      expect(saved?.totalCost).toBe(0.25);
      expect(saved?.history).toHaveLength(1);
    });

    it.each(['primaryScorer', 'scorers'] as const)('honours the manifest scorer override (%s)', async (kind) => {
      executor.nodeStatus = 'completed';
      const manifest = kind === 'primaryScorer'
        ? manifestWithPrompt('p', { metadata: { primaryScorer: 'helpfulness' } })
        : manifestWithPrompt('p', { evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.5 } });
      const result = await build().evolve('h', manifest, { ...opts, maxIterations: 1 });
      expect(result.iterations).toBe(1);
    });

    it('aggregates several declared scorers', async () => {
      executor.nodeStatus = 'completed';
      const manifest = manifestWithPrompt('p', { evaluation: { datasets: [], scorers: ['helpfulness', 'coherence'], passThreshold: 0.5 } });
      const result = await build().evolve('h', manifest, { ...opts, maxIterations: 1 });
      expect(result.passed).toBe(true);
    });
  });

  describe('scoring and history', () => {
    function datasetAgent(score: (prompt: string, caseId: string) => number, extra: Partial<ConstructorParameters<typeof GoalBasedEvolutionAgent>[0]> = {}) {
      const evaluator = scriptedEvaluator(score);
      const agent = build({
        datasetRepo: datasetRepo(makeCases(2)) as never,
        evaluationAgent: evaluator.agent as never,
        ...extra,
      });
      return { agent, evaluator };
    }
    const datasetManifest = (threshold = 0.95) => manifestWithPrompt('v1', { evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: threshold } });
    const scoped = { ...opts, organizationId: 'org-1' };

    it('revises with the local simulator and no provider key', async () => {
      const result = await build().evolve('h', manifestWithPrompt('x', { evaluation: { datasets: [], scorers: [], passThreshold: 0.99 } }), { ...opts, maxIterations: 2 });
      expect(result.error).toBeUndefined();
      expect(result.history.map((entry) => entry.revised)).toEqual([false, true]);
    });

    it('files an improving candidate as a proposal and keeps returning the baseline', async () => {
      const { agent } = datasetAgent((prompt) => (prompt === 'v2' ? 1 : 0.3), {
        reviserModel: new ScriptedModel([revision('v2')]),
        config: liveConfig(),
        mutationProposalRepo: new MutationProposalRepo(db),
      });
      const result = await agent.evolve('h', datasetManifest(), scoped);

      expect(result.error).toBeUndefined();
      expect(result.passed).toBe(false);
      expect(result.manifestHash).toBe('h');
      expect(result.bestScore).toBeCloseTo(0.3);
      expect(result.pendingApproval).toBe(true);
      expect(result.proposals).toHaveLength(1);
      expect(result.iterations).toBe(2);
    });

    it('returns the best scored manifest, never the last unscored or worse revision', async () => {
      const { agent } = datasetAgent((prompt) => (prompt === 'v1' ? 0.6 : 0.2), {
        reviserModel: new ScriptedModel([revision('v2'), revision('v3')]),
        config: liveConfig(),
      });
      const result = await agent.evolve('h', datasetManifest(), scoped);

      expect(result.passed).toBe(false);
      expect(result.manifestHash).toBe('h');
      expect(result.bestManifestHash).toBe('h');
      expect(result.bestScore).toBeCloseTo(0.6);
      expect(result.history.map((entry) => entry.manifestHash)).toContain(result.manifestHash);
    });

    it('does not revise on the final iteration, so every returned manifest was scored', async () => {
      const { agent } = datasetAgent(() => 0.5, { reviserModel: new ScriptedModel([revision('v2')]), config: liveConfig() });
      const result = await agent.evolve('h', datasetManifest(), { ...scoped, maxIterations: 2 });

      expect(result.history).toHaveLength(2);
      expect(new Set(result.history.map((entry) => entry.manifestHash))).toContain(result.manifestHash);
    });

    it('records the real manifest hash of each iteration in persisted history', async () => {
      const repo = new GoalEvolutionRepo(db);
      const { agent } = datasetAgent((prompt) => (prompt === 'v1' ? 0.4 : prompt === 'v2' ? 0.6 : 0.8), {
        reviserModel: new ScriptedModel([revision('v2'), revision('v3')]),
        config: liveConfig(),
        goalEvolutionRepo: repo,
      });
      await agent.evolve('h', datasetManifest(0.99), scoped);

      // v2 beats v1 by more than the margin, so the run files it as a proposal and ends.
      const saved = repo.findByManifestHash('org-1', 'h')?.state;
      expect(saved?.history.map((entry) => entry.manifestHash)).toEqual(['h', 'cas-hash-1']);
      expect(saved?.bestHash).toBe('h');
    });

    it('surfaces a reviser failure as the run error and keeps the baseline', async () => {
      const { agent } = datasetAgent(() => 0.3, {
        reviserModel: new ScriptedModel([errorTurn(new Error('LLM rate limit'))]),
        config: liveConfig(),
      });
      const result = await agent.evolve('h', datasetManifest(), scoped);

      expect(result.error).toContain('LLM rate limit');
      expect(result.manifestHash).toBe('h');
    });

    it('stops after three model calls when the reviser never returns valid structured output', async () => {
      const reviser = new ScriptedModel(Array.from({ length: 6 }, () => structuredOutputTurn({ unexpected: true })));
      const { agent } = datasetAgent(() => 0.3, { reviserModel: reviser, config: liveConfig() });

      const result = await agent.evolve('h', datasetManifest(), scoped);

      expect(result.error).toContain('revision failed: no valid structured output after 3 attempts');
      expect(reviser.calls).toHaveLength(3);
      expect(result.manifestHash).toBe('h');
    });

    it('rejects a revision that returns the current prompt unchanged', async () => {
      const { agent } = datasetAgent(() => 0.3, { reviserModel: new ScriptedModel([revision('v1')]), config: liveConfig() });
      const result = await agent.evolve('h', datasetManifest(), scoped);
      expect(result.error).toContain('unchanged');
    });
  });

  describe('held-out evaluation', () => {
    const cases = makeCases(6);
    const { holdout, train } = splitCases(cases, 0.3);
    const heldOutIds = new Set(holdout.map((testCase) => testCase.id));
    const manifest = manifestWithPrompt('v1', { evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: 0.95 } });
    const proposalOptions = { ...opts, organizationId: 'org-1' };

    it('never shows held-out cases to the reviser', async () => {
      const reviser = new ScriptedModel([revision('v2')]);
      const evaluator = scriptedEvaluator(() => 0.2);
      const agent = new GoalBasedEvolutionAgent({
        config: liveConfig(),
        hub,
        executor: executor as unknown as ManifestGraphExecutor,
        cas: new FakeCas() as never,
        datasetRepo: datasetRepo(cases) as never,
        evaluationAgent: evaluator.agent as never,
        reviserModel: reviser,
      });
      await agent.evolve('h', manifest, { ...opts, organizationId: 'org-1', maxIterations: 2 });

      const prompt = JSON.stringify(reviser.calls[0]?.messages);
      for (const testCase of cases) {
        if (heldOutIds.has(testCase.id)) expect(prompt).not.toContain(`marker-${testCase.id}`);
      }
      expect(train.some((testCase) => prompt.includes(`marker-${testCase.id}`))).toBe(true);
    });

    function proposalAgent(score: (prompt: string, caseId: string) => number) {
      const repo = new MutationProposalRepo(db);
      const agent = new GoalBasedEvolutionAgent({
        config: liveConfig(),
        hub,
        executor: executor as unknown as ManifestGraphExecutor,
        cas: new FakeCas() as never,
        datasetRepo: datasetRepo(cases) as never,
        evaluationAgent: scriptedEvaluator(score).agent as never,
        reviserModel: new ScriptedModel([revision('v2'), revision('v3')]),
        mutationProposalRepo: repo,
      });
      return { agent, repo };
    }

    it('files no proposal when a candidate gains only on training cases', async () => {
      const { agent, repo } = proposalAgent((prompt, caseId) => (prompt === 'v1' || heldOutIds.has(caseId) ? 0.5 : 1));
      const result = await agent.evolve('h', manifest, proposalOptions);

      expect(result.pendingApproval).toBe(false);
      expect(repo.listInOrg('org-1')).toHaveLength(0);
    });

    it('files no proposal for an improvement inside the margin', async () => {
      const { agent, repo } = proposalAgent((prompt) => (prompt === 'v1' ? 0.5 : 0.52));
      await agent.evolve('h', manifest, proposalOptions);
      expect(repo.listInOrg('org-1')).toHaveLength(0);
    });

    it('files a proposal whose evaluation stays pending until an independent suite run is attached', async () => {
      const { agent, repo } = proposalAgent((prompt) => (prompt === 'v1' ? 0.5 : 0.8));
      const result = await agent.evolve('h', manifest, proposalOptions);

      expect(result.pendingApproval).toBe(true);
      const proposal = result.proposals?.[0];
      expect(proposal).toMatchObject({ sourceHash: 'h', candidateHash: 'cas-hash-1', evaluationStatus: 'pending', evaluationRunId: null, status: 'proposed' });
      expect(proposal?.changes['evaluation']).toMatchObject({ source: 'self-reported', baselineHoldoutScore: 0.5, candidateHoldoutScore: 0.8 });
      expect(repo.decide({ id: proposal!.id, organizationId: 'org-1', status: 'approved', reviewerId: 'api', reason: 'self-graded' })).toBeNull();
    });
  });

  describe('cost budget', () => {
    const datasetManifest = manifestWithPrompt('v1', { evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: 0.95 } });

    it('stops before an execution that would start past the budget', async () => {
      executor.costPerCall = 0.4;
      const agent = build({
        datasetRepo: datasetRepo(makeCases(4)) as never,
        evaluationAgent: scriptedEvaluator(() => 0.1).agent as never,
      });
      const result = await agent.evolve('h', datasetManifest, { maxIterations: 5, cooldownMs: 0, costBudget: 1, organizationId: 'org-1' });

      expect(result.error).toContain('cost budget');
      expect(result.totalCost).toBeCloseTo(1.2);
      expect(executor.calls).toHaveLength(3);
    });

    it('counts judge calls against the budget', async () => {
      const evaluator = scriptedEvaluator(() => 0.1);
      const agent = build({
        config: liveConfig(),
        datasetRepo: datasetRepo(makeCases(4)) as never,
        evaluationAgent: evaluator.agent as never,
      });
      // One judge call is estimated at ~$0.00115, so a $0.002 budget allows only one.
      const result = await agent.evolve('h', datasetManifest, { maxIterations: 5, cooldownMs: 0, costBudget: 0.002, organizationId: 'org-1' });

      expect(result.error).toContain('cost budget');
      expect(evaluator.evaluated).toHaveLength(1);
      expect(result.totalCost).toBeGreaterThan(0.001);
      expect(result.totalCost).toBeLessThanOrEqual(0.002);
    });

    it('counts the reviser call and candidate execution against the budget', async () => {
      executor.costPerCall = 0.3;
      const reviser = new ScriptedModel([revision('v2'), revision('v3')]);
      const agent = build({
        config: liveConfig(),
        reviserModel: reviser,
        datasetRepo: datasetRepo(makeCases(2)) as never,
        evaluationAgent: scriptedEvaluator(() => 0.1).agent as never,
      });
      const result = await agent.evolve('h', datasetManifest, { maxIterations: 6, cooldownMs: 0, costBudget: 1, organizationId: 'org-1' });

      expect(result.error).toContain('cost budget');
      expect(result.totalCost).toBeGreaterThan(1);
      expect(result.totalCost).toBeLessThan(1.5);
      // Baseline + candidates stop once spend crosses the budget, not at maxIterations.
      expect(reviser.remainingTurns).toBe(1);
      expect(executor.calls.length).toBeLessThan(6);
    });

    it('refuses to enforce a budget for an unpriced judge model', async () => {
      const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'unpriced-model' });
      executor.nodeStatus = 'completed';
      const result = await build({ config }).evolve('h', manifestWithPrompt('p'), opts);
      expect(result.error).toContain('no verified price');
    });
  });

  describe('single-prompt manifests', () => {
    it("revises the manifest's own prompt when it has no nodes and files that as the proposal", async () => {
      const flat = buildLeafManifest({ prompt: { systemPrompt: 'weak', userTemplate: '{{input}}' }, evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: 0.9 } });
      // A flat manifest runs as one root result whose output is its own prompt here.
      executor.execute = async (hash, manifest, options) => ({
        executionId: options.executionId, manifestHash: hash, status: 'completed', startedAt: '', endedAt: '',
        nodeResults: { root: { nodeId: 'root', status: 'completed', output: manifest.prompt.systemPrompt, latencyMs: 1, costUsd: 0, totalTokens: 1, error: '' } },
        totalCost: 0, totalLatencyMs: 1, totalTokens: 1,
      });
      const result = await build({
        config: liveConfig(),
        reviserModel: new ScriptedModel([revision('strong')]),
        mutationProposalRepo: new MutationProposalRepo(db),
        datasetRepo: datasetRepo(makeCases(4)) as never,
        evaluationAgent: scriptedEvaluator((prompt) => (prompt.includes('strong') ? 0.95 : 0.2)).agent as never,
      }).evolve('h', flat, { ...opts, organizationId: 'org-1' });

      expect(result.error).toBeUndefined();
      expect(result.proposals).toHaveLength(1);
      expect(result.proposals?.[0]?.changes).toMatchObject({ nodeId: '$root', before: 'weak', after: 'strong' });
    });
  });

  describe('caller overrides', () => {
    it("runs every execution under the run's organization so spend is charged to it", async () => {
      const agent = build({
        datasetRepo: datasetRepo(makeCases(3)) as never,
        evaluationAgent: scriptedEvaluator(() => 1).agent as never,
      });
      await agent.evolve('h', manifestWithPrompt('p', { evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: 0.7 } }), { ...opts, organizationId: 'org-7' });
      expect(executor.calls.length).toBeGreaterThan(0);
      expect(executor.calls.every((call) => call.organizationId === 'org-7')).toBe(true);
    });

    it("publishes progress events to the run's organization only", async () => {
      const received = { own: [] as string[], other: [] as string[] };
      const recorder = (into: string[]) => ({ id: 'c', send: (event: { data: unknown }) => { into.push(String((event.data as { kind?: string }).kind)); }, close: () => undefined });
      hub.subscribe('org-7', recorder(received.own));
      hub.subscribe('org-8', recorder(received.other));
      executor.nodeStatus = 'completed';

      await build().evolve('h', manifestWithPrompt('p', { evaluation: { datasets: [], scorers: [], passThreshold: 0.5 } }), { ...opts, organizationId: 'org-7' });

      expect(received.own).toEqual(['evolution_iteration', 'evolution_passed']);
      expect(received.other).toEqual([]);
    });

    it('scores against the datasets the caller names instead of the manifest ones', async () => {
      const requested: string[] = [];
      const repo = { findByIdInOrg: (id: string) => { requested.push(id); return { id }; }, findCasesInOrg: () => makeCases(2) };
      const agent = build({ datasetRepo: repo as never, evaluationAgent: scriptedEvaluator(() => 1).agent as never });
      const manifest = manifestWithPrompt('p', { evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.7 } });
      const result = await agent.evolve('h', manifest, { ...opts, organizationId: 'org-1', datasetIds: ['ds-override'] });
      expect(requested).toEqual(['ds-override']);
      expect(result.passed).toBe(true);
    });

    it('ends as passing against the caller threshold, not the manifest one', async () => {
      const manifest = manifestWithPrompt('p', { evaluation: { datasets: ['ds'], scorers: ['correctness'], passThreshold: 0.9 } });
      const deps = { datasetRepo: datasetRepo(makeCases(2)) as never, evaluationAgent: scriptedEvaluator(() => 0.6).agent as never };
      const strict = await build(deps).evolve('h', manifest, { ...opts, organizationId: 'org-1', maxIterations: 1 });
      const relaxed = await build(deps).evolve('h', manifest, { ...opts, organizationId: 'org-1', maxIterations: 1, passThreshold: 0.5 });
      expect(strict.passed).toBe(false);
      expect(relaxed.passed).toBe(true);
    });
  });

  describe('concurrency', () => {
    it('rejects a second evolution of the same manifest while one is running', async () => {
      executor.delayMs = 40;
      executor.nodeStatus = 'completed';
      const agent = build();
      const first = agent.evolve('h', manifestWithPrompt('p'), { ...opts, maxIterations: 1 });

      await expect(agent.evolve('h', manifestWithPrompt('p'), opts)).rejects.toBeInstanceOf(EvolutionInProgressError);
      await expect(first).resolves.toBeDefined();
      await expect(agent.evolve('h', manifestWithPrompt('p'), { ...opts, maxIterations: 1 })).resolves.toBeDefined();
    });

    it('enforces the configured concurrent-run limit across manifests', async () => {
      executor.delayMs = 40;
      executor.nodeStatus = 'completed';
      const agent = build();
      const running: Promise<EvolutionResult> = agent.evolve('h1', manifestWithPrompt('p'), { ...opts, maxIterations: 1 });

      await expect(agent.evolve('h2', manifestWithPrompt('p'), opts)).rejects.toBeInstanceOf(EvolutionCapacityError);
      await running;
    });

    it('releases the lock when a run ends in an error', async () => {
      executor.nodeStatus = 'completed';
      const config = buildTestConfig();
      const agent = build({ config });
      config.llm.defaultProvider = 'unavailable-provider' as AppConfig['llm']['defaultProvider'];
      await agent.evolve('h', manifestWithPrompt('p'), opts);
      await expect(agent.evolve('h', manifestWithPrompt('p'), opts)).resolves.toBeDefined();
    });
  });
});
