import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { Model, type BaseModelConfig, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import { PLATFORM_TOOL_SPECS } from '@promptsheon/shared';
import { ToolRegistry, type AgentPermissions } from '../src/application/execution-ports.js';
import { withAccess } from '../src/application/execution-service.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { AuditChain } from '../src/audit/chain.js';
import { EvalRepo } from '../src/repos/eval.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import type { ManifestToolAccess } from '../src/repos/intent.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { VersionRepo } from '../src/repos/version.js';
import { modelToolName } from '../src/tools/model-tool-name.js';
import {
  CASE_PROPOSED_ACTION, MAX_FAILING_CASES, MAX_PROPOSALS_PER_RUN, MESSAGE_CHARS, PREVIEW_CHARS, createPlatformToolAdapters,
} from '../src/tools/platform.js';
import { CLAUDE_MODEL_ID } from './helpers/claude.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildExecutorHarness, HARNESS_ORG, RecordingEvidence, withTool } from './helpers/executor-harness.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';

const ORG_A = HARNESS_ORG;
const ORG_B = 'org-b';
const allow = { authorize: () => true };
const LONG = 'x'.repeat(5_000);

function context(organizationId: string, executionId = 'execution-1', idempotencyKey?: string) {
  return { organizationId, executionId, signal: new AbortController().signal, ...(idempotencyKey ? { idempotencyKey } : {}) };
}

/** One organization's agent with a release per environment, runs, a dataset of each kind, and evaluation runs over them. */
interface Seeded {
  capabilityId: string;
  activeReleaseId: string;
  datasetId: string;
  sealedDatasetId: string;
  failingCaseId: string;
}

function seedOrganization(db: Database.Database, org: string): Seeded {
  const at = '2026-12-01T00:00:00Z';
  db.prepare("INSERT INTO orgs (id, name, slug, residency, created_at, updated_at) VALUES (?, ?, ?, 'local', ?, ?)").run(org, org, org, at, at);
  db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'WS', '', ?, ?, ?)").run(`ws-${org}`, org, at, at);
  db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', ?, ?)").run(`proj-${org}`, `ws-${org}`, at, at);
  const capability = new CapabilityRepo(db).createInOrg({ projectId: `proj-${org}`, name: `support-${org}`, description: LONG }, org)!;
  const version = new VersionRepo(db).createInOrg({ capabilityId: capability.id, version: 1, manifest: '{}', manifestHash: 'h1' }, org)!;
  const releases = new ReleaseRepo(db);
  const release = (environment: string, status: 'active' | 'canary' | 'draft') => {
    const created = releases.createInOrg({ capabilityId: capability.id, capabilityVersion: 1, capabilityVersionId: version.id, manifest: '{}', environment }, org)!;
    if (status !== 'draft') releases.updateStatusInOrg(created.id, org, status);
    return created.id;
  };
  const activeReleaseId = release('prod', 'active');
  release('staging', 'canary');
  release('dev', 'draft');
  const executions = new ExecutionRepo(db);
  for (let index = 0; index < 25; index += 1) {
    executions.create({
      capabilityVersionId: version.id, inputs: JSON.stringify({ question: LONG }), outputs: LONG, model: CLAUDE_MODEL_ID, provider: 'anthropic',
      latencyMs: 10, costUsd: 0.01, promptTokens: 1, completionTokens: 1, totalTokens: 2, error: index % 2 === 0 ? `boom ${LONG}` : '', traceId: '', environment: 'prod',
    });
  }
  const datasets = new DatasetRepo(db);
  const dataset = datasets.createInOrg({ capabilityId: capability.id, name: 'dev cases' }, org)!;
  const sealed = datasets.createInOrg({ capabilityId: capability.id, name: 'held out', sealed: true }, org)!;
  const evals = new EvalRepo(db);
  let failingCaseId = '';
  for (const target of [dataset, sealed]) {
    const run = evals.createRun({ releaseId: activeReleaseId, datasetId: target.id, scorer: 'exact' }, org)!;
    for (let seq = 0; seq < MAX_FAILING_CASES + 3; seq += 1) {
      const testCase = datasets.addCaseInOrg(target.id, org, { inputs: JSON.stringify({ secret: `${target.name} ${seq} ${LONG}` }), expected: `expected ${LONG}` })!;
      if (target === dataset && seq === 0) failingCaseId = testCase.id;
      evals.addResult({ runId: run.id, caseId: testCase.id, seq, passed: false, actual: `wrong ${LONG}`, error: seq === 0 ? `bad ${LONG}` : '', latencyMs: 5 });
    }
    evals.addResult({ runId: run.id, caseId: null, seq: 99, passed: true, actual: 'ok', error: '', latencyMs: 5 });
    evals.updateRun(run.id, { score: 0.1, passed: 1, failed: MAX_FAILING_CASES + 3, total: MAX_FAILING_CASES + 4, status: 'failed' });
  }
  return { capabilityId: capability.id, activeReleaseId, datasetId: dataset.id, sealedDatasetId: sealed.id, failingCaseId };
}

/** Platform tools over the real repos, with organizations allowed to file proposals unless a test says otherwise. */
function platformDeps(db: Database.Database) {
  const decisions = new DecisionStore(db);
  for (const org of [ORG_A, ORG_B]) decisions.configure(org, { level: 'propose', maxActionsPerDay: 20, maxSpendUsdPerDay: 5 }, 'u-admin');
  return {
    capabilities: new CapabilityRepo(db),
    releases: new ReleaseRepo(db),
    executions: new ExecutionRepo(db),
    evals: new EvalRepo(db),
    datasets: new DatasetRepo(db),
    proposals: decisions,
    governor: new AutonomyGovernor({ store: decisions, audit: new AuditChain(db, false) }),
  };
}

const PROPOSAL = { inputs: { question: 'Can I get a refund after 20 days?' }, expected: 'Explains refunds end after 17 days.', rationale: 'Run e9 answered wrongly.' };

describe('platform tools', () => {
  let db: Database.Database;
  let registry: ToolRegistry;
  let a: Seeded;
  let b: Seeded;

  beforeEach(() => {
    db = buildTestDb();
    a = seedOrganization(db, ORG_A);
    b = seedOrganization(db, ORG_B);
    registry = new ToolRegistry();
    for (const tool of createPlatformToolAdapters(platformDeps(db))) registry.register(tool);
  });
  afterEach(() => db.close());

  it('registers every platform catalog tool with no reach and a data class', () => {
    for (const name of Object.keys(PLATFORM_TOOL_SPECS)) {
      const tool = registry.get(name);
      expect(tool).toMatchObject({ reach: { network: 'none', filesystem: 'none', secrets: 'none' } });
      expect(tool?.dataClass).toBe(name === 'platform.datasets.propose_case' ? 'confidential' : 'internal');
    }
  });

  it("lists only the run's organization's agents with their serving release per environment", async () => {
    const listed = await registry.invoke('platform.agents.list', {}, context(ORG_A), allow) as { agents: Array<{ id: string; description: string; releases: unknown[] }>; total: number };
    expect(listed.total).toBe(1);
    expect(listed.agents.map((agent) => agent.id)).toEqual([a.capabilityId]);
    expect(listed.agents[0]?.releases).toEqual([
      { environment: 'prod', releaseId: a.activeReleaseId, version: 1, status: 'active', canaryPercent: 0 },
      expect.objectContaining({ environment: 'staging', status: 'canary' }),
    ]);
    expect(listed.agents[0]?.description.length).toBe(MESSAGE_CHARS + 1);
  });

  it("reads recent runs bounded and clipped, and answers another organization's agent as not found", async () => {
    const recent = await registry.invoke('platform.runs.recent', { capabilityId: a.capabilityId, limit: 20 }, context(ORG_A), allow) as { runs: Array<Record<string, string>> };
    expect(recent.runs).toHaveLength(20);
    for (const run of recent.runs) {
      expect(run['inputPreview']!.length).toBeLessThanOrEqual(PREVIEW_CHARS + 1);
      expect(run['outputPreview']!.length).toBeLessThanOrEqual(PREVIEW_CHARS + 1);
      expect(run).not.toHaveProperty('inputs');
    }
    expect(new Set(recent.runs.map((run) => run['status']))).toEqual(new Set(['failed', 'succeeded']));
    for (const run of recent.runs.filter((item) => item['status'] === 'failed')) expect(run['error']?.length).toBe(MESSAGE_CHARS + 1);
    const defaulted = await registry.invoke('platform.runs.recent', { capabilityId: a.capabilityId }, context(ORG_A), allow) as { runs: unknown[] };
    expect(defaulted.runs).toHaveLength(10);

    await expect(registry.invoke('platform.runs.recent', { capabilityId: a.capabilityId }, context(ORG_B), allow))
      .resolves.toEqual({ found: false, id: a.capabilityId, note: expect.stringMatching(/No such agent/) });
  });

  it('reads evaluation results with bounded failing cases and withholds the cases of a sealed dataset', async () => {
    const results = await registry.invoke('platform.evals.results', { releaseId: a.activeReleaseId, limit: 5 }, context(ORG_A), allow) as {
      runs: Array<{ datasetId: string; caseDetail?: string; failingCases: Array<Record<string, unknown>>; failingCasesOmitted: number }>;
    };
    expect(results.runs).toHaveLength(2);
    const open = results.runs.find((run) => run.datasetId === a.datasetId)!;
    expect(open.failingCases).toHaveLength(MAX_FAILING_CASES);
    expect(open.failingCasesOmitted).toBe(3);
    expect(open.failingCases[0]).toMatchObject({ caseId: a.failingCaseId, seq: 0 });
    for (const failing of open.failingCases) {
      for (const field of ['inputPreview', 'expectedPreview', 'actualPreview']) expect(String(failing[field]).length).toBeLessThanOrEqual(PREVIEW_CHARS + 1);
    }
    expect(String(open.failingCases[0]?.['error']).length).toBe(MESSAGE_CHARS + 1);
    const sealed = results.runs.find((run) => run.datasetId === a.sealedDatasetId)!;
    expect(sealed.caseDetail).toMatch(/sealed/);
    // Not even a failing case's id: which held-out cases fail is per-case detail, admin-only.
    expect(sealed.failingCases).toEqual([]);
    expect(sealed.failingCasesOmitted).toBe(0);
    expect(JSON.stringify(sealed)).not.toContain('held out');

    const byAgent = await registry.invoke('platform.evals.results', { capabilityId: a.capabilityId }, context(ORG_A), allow) as { runs: unknown[] };
    expect(byAgent.runs).toHaveLength(2);
    await expect(registry.invoke('platform.evals.results', { releaseId: a.activeReleaseId }, context(ORG_B), allow)).resolves.toMatchObject({ found: false });
    await expect(registry.invoke('platform.evals.results', { capabilityId: a.capabilityId }, context(ORG_B), allow)).resolves.toMatchObject({ found: false });
  });

  it('files a proposed case for review without changing the dataset', async () => {
    const cases = () => new DatasetRepo(db).findCasesInOrg(a.datasetId, ORG_A)!.length;
    const before = cases();
    const filed = await registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_A, 'execution-1', 'key-1'), allow) as { proposed: boolean; proposalId: string };
    expect(filed).toMatchObject({ proposed: true, datasetId: a.datasetId, status: 'awaiting-review' });
    expect(cases()).toBe(before);
    const [record] = new DecisionStore(db).list(ORG_A, { subjectKind: 'dataset', subjectId: a.datasetId, limit: 10 });
    expect(record).toMatchObject({
      id: filed.proposalId, actorKind: 'platform', actorId: 'agent-run:execution-1', action: CASE_PROPOSED_ACTION, reason: PROPOSAL.rationale,
      evidence: { status: 'awaiting-review', case: { inputs: JSON.stringify(PROPOSAL.inputs), expected: PROPOSAL.expected, description: '' } },
    });

    // A retried call with the same key files nothing new.
    const retried = await registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_A, 'execution-1', 'key-1'), allow);
    expect(retried).toMatchObject({ proposed: true, proposalId: filed.proposalId });
    expect(new DecisionStore(db).list(ORG_A, { limit: 10 })).toHaveLength(1);
  });

  it('caps the proposals of one run and refuses sealed and foreign datasets', async () => {
    for (let index = 1; index < MAX_PROPOSALS_PER_RUN; index += 1) {
      await registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_A, 'execution-1', `key-${index}`), allow);
    }
    await expect(registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_A, 'execution-1', 'key-last'), allow))
      .resolves.toMatchObject({ proposed: true });
    await expect(registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_A, 'execution-1', 'key-over'), allow))
      .resolves.toMatchObject({ proposed: false, note: expect.stringMatching(/already proposed/) });
    // Another run has its own allowance.
    await expect(registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_A, 'execution-2', 'key-1'), allow))
      .resolves.toMatchObject({ proposed: true });

    await expect(registry.invoke('platform.datasets.propose_case', { datasetId: a.sealedDatasetId, ...PROPOSAL }, context(ORG_A), allow))
      .resolves.toMatchObject({ proposed: false, note: expect.stringMatching(/sealed/) });
    await expect(registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_B), allow))
      .resolves.toMatchObject({ proposed: false, found: false });
    expect(new DecisionStore(db).list(ORG_B, { limit: 10 })).toEqual([]);
    expect(new DecisionStore(db).list(ORG_A, { subjectId: a.sealedDatasetId, limit: 10 })).toEqual([]);
  });

  it('files nothing while autonomy is halted, below the propose level, or over the daily action cap', async () => {
    const store = new DecisionStore(db);
    const tryPropose = (key: string) => registry.invoke('platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL }, context(ORG_A, 'execution-9', key), allow);
    store.setHalted(ORG_A, true, 'incident review', 'u-admin');
    await expect(tryPropose('k1')).resolves.toMatchObject({ proposed: false, note: expect.stringMatching(/halted: incident review/) });
    store.setHalted(ORG_A, false, null, 'u-admin');
    store.configure(ORG_A, { level: 'observe', maxActionsPerDay: 20, maxSpendUsdPerDay: 5 }, 'u-admin');
    await expect(tryPropose('k2')).resolves.toMatchObject({ proposed: false, note: expect.stringMatching(/level is observe/) });
    store.configure(ORG_A, { level: 'propose', maxActionsPerDay: 1, maxSpendUsdPerDay: 5 }, 'u-admin');
    await expect(tryPropose('k3')).resolves.toMatchObject({ proposed: true });
    await expect(tryPropose('k4')).resolves.toMatchObject({ proposed: false, note: expect.stringMatching(/cap|limit/i) });
    // Each filed proposal is a platform decision at the level it was taken under.
    expect(store.list(ORG_A, { subjectKind: 'dataset', limit: 10 })).toEqual([expect.objectContaining({ actorKind: 'platform', autonomyLevel: 'propose' })]);
  });

  it('rejects invalid input before touching anything', async () => {
    const invalid = [
      ['platform.agents.list', { limit: 51 }],
      ['platform.agents.list', { organizationId: ORG_B }],
      ['platform.runs.recent', { capabilityId: '' }],
      ['platform.runs.recent', { capabilityId: a.capabilityId, limit: 21 }],
      ['platform.evals.results', {}],
      ['platform.evals.results', { releaseId: a.activeReleaseId, capabilityId: a.capabilityId }],
      ['platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL, rationale: '' }],
      ['platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL, inputs: 'text' }],
      ['platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL, inputs: { big: 'y'.repeat(20_001) } }],
      ['platform.datasets.propose_case', { datasetId: a.datasetId, ...PROPOSAL, organizationId: ORG_B }],
    ] as const;
    for (const [name, input] of invalid) {
      await expect(registry.invoke(name, { ...input }, context(ORG_A), allow), `${name} ${JSON.stringify(input).slice(0, 80)}`).rejects.toThrow(/input is invalid/);
    }
    expect(new DecisionStore(db).list(ORG_A, { limit: 10 })).toEqual([]);
  });
});

/** A turn of the {@link ScriptedModel}: call a catalog tool, or answer with text. */
type Turn = { tool: string; input: Record<string, unknown> } | { text: string };

/**
 * A Strands model that plays back a fixed script, one turn per model call,
 * so the real executor, tool policy and registry run without Claude.
 */
class ScriptedModel extends Model<BaseModelConfig> {
  private config: BaseModelConfig = { modelId: CLAUDE_MODEL_ID };
  private turn = 0;

  constructor(private readonly turns: readonly Turn[]) {
    super();
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig };
  }

  getConfig(): BaseModelConfig {
    return this.config;
  }

  async *stream(_messages: Message[]): AsyncIterable<ModelStreamEvent> {
    const next = this.turns[this.turn] ?? { text: 'done' };
    this.turn += 1;
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if ('tool' in next) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: modelToolName(next.tool), toolUseId: `call-${this.turn}` } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(next.input) } };
      yield { type: 'modelContentBlockStopEvent' };
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
      return;
    }
    yield { type: 'modelContentBlockStartEvent' };
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: next.text } };
    yield { type: 'modelContentBlockStopEvent' };
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' };
  }
}

describe('platform tools inside an agent run', () => {
  let db: Database.Database;
  let registry: ToolRegistry;
  let a: Seeded;

  beforeEach(() => {
    db = buildTestDb();
    a = seedOrganization(db, ORG_A);
    seedOrganization(db, ORG_B);
    registry = new ToolRegistry();
    for (const tool of createPlatformToolAdapters(platformDeps(db))) registry.register(tool);
  });
  afterEach(() => db.close());

  /** Runs one node declaring `declared` whose model makes `turns`, under the production tool policy. */
  async function run(declared: readonly string[], turns: readonly Turn[], access?: { permissions?: AgentPermissions }) {
    const evidence = new RecordingEvidence();
    const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID, credentials: { anthropicApiKey: 'unused' } });
    const { executor } = buildExecutorHarness({ config, evidence, modelFactory: () => new ScriptedModel(turns) });
    const node = declared.reduce(withTool, buildSubCapability('n1'));
    const trace = await executor.execute('agent-hash', buildManifest([node]), {
      executionId: 'run-1', inputs: {}, organizationId: ORG_A, toolRegistry: registry, ...access,
    });
    return { trace, decisions: evidence.payloads('permission.decided') };
  }

  const proposals = () => new DecisionStore(db).list(ORG_A, { limit: 10 });
  const propose = { tool: 'platform.datasets.propose_case', input: { datasetId: '', ...PROPOSAL } };
  /** Access of an intent-built manifest, as `ExecutionService` derives it from the grants a person decided. */
  const granted = (limits: ManifestToolAccess['limits']) => withAccess({ granted: Object.keys(limits), pending: [], limits });

  it('runs a declared read tool through the Cedar tool policy, scoped to the run organization', async () => {
    const { trace, decisions } = await run(['platform.agents.list'], [{ tool: 'platform.agents.list', input: {} }, { text: 'listed' }]);
    expect(trace.status).toBe('completed');
    expect(decisions).toEqual([{ toolName: 'platform.agents.list', allowed: true, policies: ['agent-calls-declared-tool'] }]);
    expect(trace.nodeResults['n1']?.toolCalls).toMatchObject([{ tool: 'platform.agents.list', result: { agents: [{ id: a.capabilityId }], total: 1 } }]);
  });

  it('never lets a manifest call a platform tool it does not declare', async () => {
    const write = { ...propose, input: { ...propose.input, datasetId: a.datasetId } };
    const { trace } = await run(['platform.agents.list'], [write, { text: 'done' }]);
    expect(trace.nodeResults['n1']?.toolCalls ?? []).toEqual([]);
    expect(proposals()).toEqual([]);

    // Permissions from an agent specification that leave the tool out refuse it even when the manifest declares it.
    const refused = await run(['platform.datasets.propose_case'], [write, { text: 'done' }], {
      permissions: { tools: ['platform.agents.list'], network: 'none', filesystem: 'none', secrets: 'none', delegation: false },
    });
    expect(refused.decisions).toEqual([{ toolName: 'platform.datasets.propose_case', allowed: false, policies: [] }]);
    expect(proposals()).toEqual([]);
  });

  it('refuses the write without a grant, and under a default grant, and files it under a deliberate one', async () => {
    const write = { ...propose, input: { ...propose.input, datasetId: a.datasetId } };
    const declared = ['platform.agents.list', 'platform.datasets.propose_case'];

    const ungranted = await run(declared, [write, { text: 'done' }], granted({ 'platform.agents.list': { grantId: 'g1', dataCeiling: 'internal' } }));
    expect(ungranted.decisions).toEqual([{ toolName: 'platform.datasets.propose_case', allowed: false, policies: [] }]);
    expect(proposals()).toEqual([]);

    // A grant at the default ceiling covers the reads, not the write.
    const defaultGrant = await run(declared, [write, { text: 'done' }], granted({ 'platform.datasets.propose_case': { grantId: 'g2', dataCeiling: 'internal' } }));
    expect(defaultGrant.decisions).toEqual([{ toolName: 'platform.datasets.propose_case', allowed: false, policies: ['tool-data-beyond-grant'] }]);
    expect(proposals()).toEqual([]);

    const deliberate = await run(declared, [write, { text: 'done' }], granted({ 'platform.datasets.propose_case': { grantId: 'g3', dataCeiling: 'confidential' } }));
    expect(deliberate.decisions).toEqual([{ toolName: 'platform.datasets.propose_case', allowed: true, policies: ['agent-calls-declared-tool'] }]);
    expect(proposals()).toEqual([expect.objectContaining({ action: CASE_PROPOSED_ACTION, subjectId: a.datasetId, actorId: 'agent-run:run-1' })]);
  });
});
