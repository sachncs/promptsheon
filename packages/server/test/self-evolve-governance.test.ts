import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CasStore, type Manifest } from '@promptsheon/shared';
import { GoalBasedEvolutionAgent } from '../src/agents/evolution/goal-evolver.js';
import type { ExecutionTrace, ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import { MutationPromotionService } from '../src/application/mutation-promotion-service.js';
import { SelfEvolveService } from '../src/application/self-evolve-service.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { MutationProposalRepo } from '../src/repos/mutation-proposal.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { SelfEvolveCycleRepo } from '../src/repos/self-evolve-cycle.js';
import { SseHub } from '../src/sse/hub.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, buildManifest, buildSubCapability } from './helpers/manifest.js';
import { RECORD_ENV, type ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

const ORG = 'org-a';
const CAP = 'cap-a';
const WEAK_PROMPT = 'weak prompt';
/** Output budget for the reviser's structured revision. */
const REVISER_MAX_TOKENS = 2048;
/** Recording waits on the live API; replay answers at once. */
const TEST_TIMEOUT_MS = process.env[RECORD_ENV] === '1' ? 60_000 : 5_000;

/** Executes by echoing node `a`'s prompt and reporting node `a` as the weak one. */
class EchoExecutor {
  organizations: Array<string | undefined> = [];

  async execute(hash: string, manifest: Manifest, options: { executionId: string; organizationId?: string }): Promise<ExecutionTrace> {
    this.organizations.push(options.organizationId);
    const output = manifest.nodes[0]?.manifest.prompt.systemPrompt ?? '';
    return {
      executionId: options.executionId,
      manifestHash: hash,
      status: 'completed',
      startedAt: '2026-01-01T00:00:00Z',
      endedAt: '2026-01-01T00:00:01Z',
      nodeResults: { a: { nodeId: 'a', status: 'failed', output, latencyMs: 1, costUsd: 0.001, totalTokens: 10, error: 'weak' } },
      totalCost: 0.001,
      totalLatencyMs: 1,
      totalTokens: 10,
    };
  }
}

function twoNodeManifest(prompt: string): Manifest {
  const node = (id: string) => buildSubCapability(id, { manifest: buildLeafManifest({ id: `${id}-m`, prompt: { systemPrompt: prompt, userTemplate: '{{input}}' } }) });
  // The goal keeps Claude's revision short, so it fits the reviser's output budget.
  return buildManifest([node('a'), node('b')], [], {
    evaluation: { datasets: [], scorers: ['correctness'], passThreshold: 0.7 },
    metadata: { ...buildLeafManifest().metadata, goal: 'Answer each question with a good answer. Keep any revised system prompt under 40 words.' },
  });
}

describe('self-evolve governance, end to end', () => {
  let db: Database.Database;
  let casDir: string;
  let hub: SseHub;
  let replay: ClaudeReplay;

  beforeEach(async () => {
    replay = await startClaude('self-evolve-governance');
    db = buildTestDb();
    casDir = await mkdtemp(join(tmpdir(), 'self-evolve-cas-'));
    hub = new SseHub();
  });

  afterEach(async () => {
    await replay.close();
    hub.destroy();
    db.close();
    await rm(casDir, { recursive: true, force: true });
  });

  it('turns a regressed release into a pending proposal that cannot be approved or promoted on its own scores', async () => {
    db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws', 'WS', '', ?, '2026-01-01', '2026-01-01')`).run(ORG);
    db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('proj', 'ws', 'P', '', '2026-01-01', '2026-01-01')`).run();
    db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, 'proj', 'C', '', '2026-01-01', '2026-01-01')`).run(CAP);

    const capabilities = new CapabilityRepo(db);
    const datasets = new DatasetRepo(db);
    const releases = new ReleaseRepo(db);
    const proposals = new MutationProposalRepo(db);
    const cycles = new SelfEvolveCycleRepo(db);
    const cas = new CasStore(casDir);

    const dataset = datasets.createInOrg({ capabilityId: CAP, name: 'golden' }, ORG)!;
    for (let i = 0; i < 4; i++) {
      const added = datasets.addCase(dataset.id, { inputs: JSON.stringify({ q: `case-${i}` }), expected: JSON.stringify('good answer') });
      // Fixed case ids fix the held-out split, and with it the reviser's request.
      db.prepare('UPDATE dataset_cases SET id = ? WHERE id = ?').run(`case-${i}`, added.id);
    }
    capabilities.updateInOrg(CAP, ORG, { selfEvolveEnabled: true, selfEvolveMinScore: 0.8, selfEvolveMaxRevisions: 3, selfEvolveCooldownSec: 0, selfEvolveTargetEnv: 'prod', selfEvolveDatasetId: dataset.id });
    const release = releases.create({ capabilityId: CAP, capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(twoNodeManifest(WEAK_PROMPT)), environment: 'prod' });
    releases.updateStatusInOrg(release.id, ORG, 'active');

    const executor = new EchoExecutor();
    const judge = {
      listEvaluators: () => ['correctness'],
      evaluate: async (input: { actual: string }) => ({ score: input.actual === WEAK_PROMPT ? 0.3 : 0.95, passed: true, reasoning: 'fixed score' }),
      // Scores are fixed, so binding the judge to the cycle's spend and cancel changes nothing.
      billedTo: () => judge,
    };
    const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });
    const evolver = new GoalBasedEvolutionAgent({
      config,
      hub,
      executor: executor as unknown as ManifestGraphExecutor,
      cas,
      mutationProposalRepo: proposals,
      datasetRepo: datasets,
      // The judge scores Claude's revised prompt well and the release prompt badly.
      evaluationAgent: judge as never,
      reviserModel: claudeModel(replay, REVISER_MAX_TOKENS),
    });
    const service = new SelfEvolveService({
      config: { selfEvolve: { enabled: true, defaultCooldownSec: 0, maxConcurrent: 1, cycleBudgetUsd: 1 } },
      capabilities, releases, datasets, cycles, evolver, logger: { info: () => undefined, error: () => undefined },
    });

    expect(await service.start(CAP, ORG, 'regression')).toMatchObject({ ok: true });
    await service.idle();

    const state = service.state(CAP, ORG)!;
    expect(state).toMatchObject({ status: 'proposed', lastEvalScore: 0.3, lastCycle: { candidateScore: 0.95, trigger: 'regression' } });
    expect(executor.organizations.every((organizationId) => organizationId === ORG)).toBe(true);

    // The proposal records the revision and is still unverified.
    const proposal = proposals.findInOrg(state.lastProposalId!, ORG)!;
    expect(proposal).toMatchObject({ status: 'proposed', evaluationStatus: 'pending', candidateHash: state.lastRevisionHash });
    expect(replay.requests).toHaveLength(1);
    expect(proposal.changes).toMatchObject({ nodeId: 'a', before: WEAK_PROMPT, after: expect.any(String) });
    expect(proposal.changes['after']).not.toBe(WEAK_PROMPT);
    expect(String(proposal.changes['after']).length).toBeGreaterThan(0);

    // Validation reads the candidate from CAS and requires its capability stamp, which promotion needs.
    const promotion = new MutationPromotionService(proposals, cas, new ManifestRepo(db), releases);
    await expect(promotion.validate({ proposalId: proposal.id, organizationId: ORG })).resolves.toMatchObject({ status: 'validated' });

    // Self-reported scores can neither approve nor promote it.
    expect(proposals.decide({ id: proposal.id, organizationId: ORG, status: 'approved', reviewerId: 'system', reason: 'self-graded' })).toBeNull();
    await expect(promotion.promote({ proposalId: proposal.id, organizationId: ORG, actorId: 'system', environment: 'prod' })).rejects.toThrow(/approved before promotion/);
    expect(releases.findActiveByCapabilityAndEnv(CAP, 'prod').map((active) => active.id)).toEqual([release.id]);
  }, TEST_TIMEOUT_MS);
});
