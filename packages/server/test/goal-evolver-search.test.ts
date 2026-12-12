import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { Manifest, ToolSpec } from '@promptsheon/shared';
import { GoalBasedEvolutionAgent, type EvolutionOptions, type ModelTier } from '../src/agents/evolution/goal-evolver.js';
import type { ExecutionTrace, ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { MutationProposalRepo } from '../src/repos/mutation-proposal.js';
import { SseHub } from '../src/sse/hub.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, buildManifest, buildSubCapability } from './helpers/manifest.js';

const ORG = 'org-1';
const CAP = 'cap-1';
/** A model the price table does not know; the node starts on it. */
const START_MODEL = 'claude-legacy-unpriced';
/** The one priced Claude model, the tier a model mutation may move to. */
const PRICED_MODEL = 'claude-haiku-5-5';
/** The same priced model reached through another provider: still never a valid target. */
const OTHER_PROVIDER_TIER: ModelTier = { provider: 'bedrock', modelId: `us.anthropic.${PRICED_MODEL}` };

function tool(name: string): ToolSpec {
  return { name, description: `the ${name} tool`, inputSchema: {}, config: {} };
}

/** Node `a` on {@link START_MODEL} with the `search` and `delete_all` tools, and a plain node `b`. */
function toolManifest(): Manifest {
  const a = buildSubCapability('a', {
    manifest: buildLeafManifest({
      id: 'a-m',
      model: { provider: 'anthropic', modelId: START_MODEL, temperature: 0, maxTokens: 100 },
      tools: [tool('search'), tool('delete_all')],
    }),
  });
  return buildManifest([a, buildSubCapability('b')], [], { evaluation: { datasets: ['ds'], scorers: [], passThreshold: 0.9 } });
}

/**
 * Runs each node by reporting its provider, model and tools as output, so
 * the scorer can grade the configuration. Node `a` fails (the weakest) and
 * calls `search` once per run unless told its calls went unrecorded.
 */
class ConfigEchoExecutor {
  runs: Array<{ provider: string; modelId: string; tools: string[] }> = [];
  recordToolCalls = true;

  async execute(hash: string, manifest: Manifest, options: { executionId: string }): Promise<ExecutionTrace> {
    const node = manifest.nodes.find((candidate) => candidate.id === 'a')!.manifest;
    const tools = node.tools.map((spec) => spec.name);
    this.runs.push({ provider: node.model.provider, modelId: node.model.modelId, tools });
    return {
      executionId: options.executionId,
      manifestHash: hash,
      status: 'completed',
      startedAt: '2026-01-01T00:00:00Z',
      endedAt: '2026-01-01T00:00:01Z',
      nodeResults: {
        a: {
          nodeId: 'a', status: 'failed', output: `${node.model.provider}/${node.model.modelId}|${tools.join(',')}`, latencyMs: 100, costUsd: 0, totalTokens: 1, error: 'weak',
          ...(this.recordToolCalls ? { toolCalls: [{ tool: 'search', args: {} }] } : {}),
        },
        b: { nodeId: 'b', status: 'completed', output: '', latencyMs: 1, costUsd: 0, totalTokens: 1, error: '', toolCalls: [] },
      },
      totalCost: 0,
      totalLatencyMs: 101,
      totalTokens: 2,
    };
  }
}

class CountingCas {
  writes = 0;
  async writeObject(): Promise<string> {
    this.writes += 1;
    return `cand-${this.writes}`;
  }
}

describe('goal evolver search beyond prompts', () => {
  let db: Database.Database;
  let hub: SseHub;
  let executor: ConfigEchoExecutor;
  let proposals: MutationProposalRepo;
  let datasets: DatasetRepo;
  let datasetId: string;

  beforeEach(() => {
    db = buildTestDb();
    hub = new SseHub();
    executor = new ConfigEchoExecutor();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'O', 'o', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run(ORG);
    db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws', 'WS', '', ?, '2026-01-01', '2026-01-01')`).run(ORG);
    db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('proj', 'ws', 'P', '', '2026-01-01', '2026-01-01')`).run();
    db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, 'proj', 'C', '', '2026-01-01', '2026-01-01')`).run(CAP);
    proposals = new MutationProposalRepo(db);
    datasets = new DatasetRepo(db);
    datasetId = datasets.createInOrg({ capabilityId: CAP, name: 'golden' }, ORG)!.id;
    for (let i = 0; i < 6; i++) datasets.addCase(datasetId, { inputs: JSON.stringify({ q: `q${i}` }), expected: JSON.stringify('a') });
  });

  afterEach(() => {
    hub.destroy();
    db.close();
  });

  /** Runs the evolver with the configuration scored by `score(actual)`, where actual is `provider/model|tools`. */
  async function evolve(score: (actual: string) => number, options: Partial<EvolutionOptions>) {
    const evaluationAgent = {
      listEvaluators: () => ['deterministic'],
      evaluate: async (input: { actual: string }) => ({ score: score(input.actual), passed: true, reasoning: 'scripted' }),
      billedTo: () => evaluationAgent,
    };
    const agent = new GoalBasedEvolutionAgent({
      config: buildTestConfig(),
      hub,
      executor: executor as unknown as ManifestGraphExecutor,
      cas: new CountingCas() as never,
      mutationProposalRepo: proposals,
      datasetRepo: datasets,
      evaluationAgent: evaluationAgent as never,
    });
    return agent.evolve('h0', toolManifest(), { maxIterations: 6, cooldownMs: 0, costBudget: 10, organizationId: ORG, datasetIds: [datasetId], ...options });
  }

  const tiers: ModelTier[] = [
    OTHER_PROVIDER_TIER,
    { provider: 'openai', modelId: 'gpt-4o' },
    { provider: 'anthropic', modelId: PRICED_MODEL },
  ];

  it('files a model mutation within the provider when the other tier beats the baseline', async () => {
    const result = await evolve((actual) => (actual.includes(PRICED_MODEL) ? 0.9 : 0.4), { mutationKinds: ['model'], modelTiers: tiers });

    expect(result.error).toBeUndefined();
    const [proposal] = result.proposals;
    expect(result.proposals).toHaveLength(1);
    expect(proposal).toMatchObject({ mutationKind: 'model', authorType: 'system', evaluationStatus: 'pending' });
    expect(proposal?.changes).toMatchObject({
      nodeId: 'a',
      before: { provider: 'anthropic', modelId: START_MODEL },
      after: { provider: 'anthropic', modelId: PRICED_MODEL },
    });
    // The other provider's tier was never even run.
    expect(executor.runs.every((run) => run.provider === 'anthropic')).toBe(true);
    expect(proposals.listInOrg(ORG).map((stored) => stored.mutationKind)).toEqual(['model']);
  });

  it('never moves a node to another provider, even when that is the only tier offered', async () => {
    const result = await evolve((actual) => (actual.startsWith('anthropic/') ? 0.2 : 1), { mutationKinds: ['model'], modelTiers: [OTHER_PROVIDER_TIER, { provider: 'openai', modelId: 'gpt-4o' }] });

    expect(result.proposals).toEqual([]);
    expect(result.iterations).toBe(1);
    expect(executor.runs.every((run) => run.provider === 'anthropic' && run.modelId === START_MODEL)).toBe(true);
  });

  it('skips a tier without a verified price, whose spend could not be bounded', async () => {
    const result = await evolve(() => 0.4, { mutationKinds: ['model'], modelTiers: [{ provider: 'anthropic', modelId: 'claude-unpriced-tier' }] });
    expect(result.iterations).toBe(1);
    expect(result.proposals).toEqual([]);
  });

  it('files no model mutation that fails to beat the baseline by the margin', async () => {
    const result = await evolve((actual) => (actual.includes(PRICED_MODEL) ? 0.43 : 0.4), { mutationKinds: ['model'], modelTiers: tiers, minImprovement: 0.05 });

    expect(result.iterations).toBe(2);
    expect(result.proposals).toEqual([]);
    expect(proposals.listInOrg(ORG)).toEqual([]);
  });

  it('proposes removing a declared tool the weakest node never called, never one it called', async () => {
    const result = await evolve((actual) => (actual.endsWith('|search') ? 0.95 : actual.endsWith('|delete_all') ? 1 : 0.4), { mutationKinds: ['tool'] });

    // Only delete_all was a candidate: the node called search in every scored run.
    expect(executor.runs.some((run) => run.tools.join(',') === 'delete_all')).toBe(false);
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]).toMatchObject({ mutationKind: 'tool', changes: { nodeId: 'a', removedTool: 'delete_all' } });
  });

  it('files no tool mutation that does not beat the baseline', async () => {
    const result = await evolve(() => 0.4, { mutationKinds: ['tool'] });
    expect(result.iterations).toBe(2);
    expect(result.proposals).toEqual([]);
  });

  it('judges no tool unused when the node ran without a recorded trajectory', async () => {
    executor.recordToolCalls = false;
    const result = await evolve(() => 0.4, { mutationKinds: ['tool'] });
    expect(result.iterations).toBe(1);
    expect(executor.runs.every((run) => run.tools.length === 2)).toBe(true);
  });

  it('tries model tiers before unused tools, and stops at the first that beats the baseline', async () => {
    const result = await evolve((actual) => (actual.endsWith('|search') ? 0.95 : 0.4), { mutationKinds: ['tool', 'model'], modelTiers: tiers });

    // Baseline, the priced tier, then the tool removal that won.
    expect(result.iterations).toBe(3);
    // Each assessment is one goal run plus one run per case.
    const perAssessment = 1 + 6;
    const assessed = [0, 1, 2].map((index) => executor.runs[index * perAssessment]);
    expect(assessed).toEqual([
      { provider: 'anthropic', modelId: START_MODEL, tools: ['search', 'delete_all'] },
      { provider: 'anthropic', modelId: PRICED_MODEL, tools: ['search', 'delete_all'] },
      { provider: 'anthropic', modelId: START_MODEL, tools: ['search'] },
    ]);
    expect(executor.runs).toHaveLength(3 * perAssessment);
    expect(result.proposals.map((proposal) => proposal.mutationKind)).toEqual(['tool']);
  });

  it('searches nothing but prompts unless other kinds are enabled', async () => {
    // Without a reviser model, a prompt revision fails; the point is that no structural candidate ran first.
    const result = await evolve(() => 0.4, { modelTiers: tiers });
    expect(result.iterations).toBe(1);
    expect(result.error).toMatch(/^revision failed/);
    expect(new Set(executor.runs.map((run) => `${run.modelId}|${run.tools.join(',')}`))).toEqual(new Set([`${START_MODEL}|search,delete_all`]));
  });
});
