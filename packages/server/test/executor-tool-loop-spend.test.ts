import { afterEach, describe, expect, it } from 'vitest';
import type { CostLimitConfig } from '../src/hardening/cost-caps.js';
import { DEFAULT_MAX_TURNS } from '../src/agents/executor/executor.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { buildTestDb } from './helpers/db.js';
import { ScriptedModel, textTurn, toolUseTurn, type ScriptedTurn } from './helpers/scripted-model.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { ScriptedAdapter } from './helpers/scripted-adapter.js';
import { buildTestConfig } from './helpers/config.js';
import { HARNESS_ORG, RecordingEvidence, adapterNode, buildExecutorHarness, buildTool, buildToolRegistry, withTool } from './helpers/executor-harness.js';

/** 20k input tokens on claude-haiku-5-5 cost $0.002; a few turns stay below its long-prompt tier. */
const TURN_USAGE = { inputTokens: 20_000, outputTokens: 0 };

function loopingTurns(count: number): ScriptedTurn[] {
  return Array.from({ length: count }, (_, i) => ({ ...toolUseTurn('lookup', { i }, `tu-${i}`), usage: TURN_USAGE }));
}

function toolNode(modelId: string, provider = 'simulated') {
  const node = withTool(buildSubCapability('n1'), 'lookup');
  return { ...node, manifest: { ...node.manifest, model: { ...node.manifest.model, provider, modelId, maxTokens: 1000 } } };
}

const openDbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function ledgerCap(perInvocationUsd: number, orgDailyUsd = 100): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd, orgDailyUsd, capabilityDailyUsd: 100, ledger: new SqliteCostLedger(db) };
}

async function runLoop(model: ScriptedModel, costCap?: CostLimitConfig, maxCostUsd?: number) {
  const { registry, authorizer } = buildToolRegistry([buildTool('lookup')]);
  const harness = buildExecutorHarness({ modelFactory: () => model, ...(costCap ? { costCap, costOrgId: 'org-1' } : {}) });
  const trace = await harness.executor.execute('hash', buildManifest([toolNode('claude-haiku-5-5')]), {
    executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
  });
  return { trace, harness };
}

describe('tool-loop spend control', () => {
  it('stops a looping tool node once the per-invocation cap would be exceeded and books the spend', async () => {
    const costCap = ledgerCap(0.005);
    const model = new ScriptedModel([...loopingTurns(8), textTurn('never reached')]);

    const { trace, harness } = await runLoop(model, costCap);

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain('cost-cap: per-invocation $0.005 exceeded');
    expect(model.calls).toHaveLength(3);
    expect(trace.nodeResults['n1']?.costUsd).toBeCloseTo(0.006, 6);
    expect(costCap.ledger.todayUsed('org-1')).toBeCloseTo(0.006, 6);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('refuses a later call when the daily cap has no room for the loop so far', async () => {
    const costCap = ledgerCap(100, 0.005);
    const model = new ScriptedModel([...loopingTurns(8), textTurn('never reached')]);

    const { trace, harness } = await runLoop(model, costCap);

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain('cost-cap: org-daily $0.005 exceeded');
    expect(model.calls.length).toBeLessThan(5);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('stops a tool loop at the run budget, below every cost cap', async () => {
    const model = new ScriptedModel([...loopingTurns(8), textTurn('never reached')]);

    const { trace, harness } = await runLoop(model, ledgerCap(100), 0.005);

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain('run budget $0.005 exceeded in the tool loop');
    expect(model.calls).toHaveLength(3);
    // A call is refused when the spend so far plus its estimate would pass the budget; a call that
    // then bills more than estimated can overshoot by that difference, here under one $0.002 turn.
    expect(trace.totalCost).toBeCloseTo(0.006, 6);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('refuses a node whose estimate alone exceeds the run budget, before the model is called', async () => {
    const model = new ScriptedModel([textTurn('never reached')]);

    const { trace } = await runLoop(model, ledgerCap(100), 0.000_001);

    expect(trace.nodeResults['n1']?.error).toContain('run budget $0.000001 exceeded before the node');
    expect(model.calls).toHaveLength(0);
    expect(trace.totalCost).toBe(0);
  });

  it('prices each call of a loop on its own, not the loop total at the long-prompt tier', async () => {
    // Six 20k-token calls: 120k in total passes the 100k long-prompt threshold, no single call does.
    const model = new ScriptedModel([...loopingTurns(5), textTurn('done', TURN_USAGE)]);

    const { trace } = await runLoop(model, ledgerCap(0.5));

    expect(trace.status).toBe('completed');
    expect(trace.nodeResults['n1']?.costUsd).toBeCloseTo(6 * 0.002, 9);
  });

  it('lets a loop that stays within the caps finish', async () => {
    const model = new ScriptedModel([...loopingTurns(2), textTurn('done', TURN_USAGE)]);

    const { trace } = await runLoop(model, ledgerCap(0.5));

    expect(trace.status).toBe('completed');
    expect(trace.nodeResults['n1']?.output).toBe('done');
  });

  it('fails a node whose model keeps calling tools after the default turn cap', async () => {
    const model = new ScriptedModel([...loopingTurns(DEFAULT_MAX_TURNS + 5), textTurn('never reached')]);

    const { trace } = await runLoop(model);

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain(`turn limit of ${DEFAULT_MAX_TURNS}`);
    expect(model.calls).toHaveLength(DEFAULT_MAX_TURNS);
  });
});

describe('tool-loop model evidence', () => {
  it('records one model.called entry per model call with its own tokens and cost', async () => {
    const evidence = new RecordingEvidence();
    const model = new ScriptedModel([
      { ...toolUseTurn('lookup', { i: 0 }, 'tu-0'), usage: { inputTokens: 1000, outputTokens: 10 } },
      { ...textTurn('final answer'), usage: { inputTokens: 3000, outputTokens: 40 } },
    ]);
    const { registry, authorizer } = buildToolRegistry([buildTool('lookup')]);
    const { executor } = buildExecutorHarness({ modelFactory: () => model, evidence });

    await executor.execute('hash', buildManifest([toolNode('claude-haiku-5-5')]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    });

    const calls = evidence.payloads('model.called');
    expect(calls.map((call) => [call['promptTokens'], call['completionTokens']])).toEqual([[1000, 10], [3000, 40]]);
    expect(calls[0]?.['costUsd']).toBeCloseTo((1000 * 0.1 + 10 * 0.5) / 1_000_000, 9);
    expect(calls[1]?.['costUsd']).toBeCloseTo((3000 * 0.1 + 40 * 0.5) / 1_000_000, 9);
    expect(calls[1]).toMatchObject({ provider: 'simulated', model: 'claude-haiku-5-5', outputLength: 'final answer'.length });
    expect(calls[1]?.['latencyMs']).toBeGreaterThanOrEqual(0);
  });

  it('records nothing for a model call the spend guard cancelled', async () => {
    const evidence = new RecordingEvidence();
    const model = new ScriptedModel([...loopingTurns(8), textTurn('never reached')]);
    const { registry, authorizer } = buildToolRegistry([buildTool('lookup')]);
    const { executor } = buildExecutorHarness({ modelFactory: () => model, evidence, costCap: ledgerCap(0.005), costOrgId: 'org-1' });

    await executor.execute('hash', buildManifest([toolNode('claude-haiku-5-5')]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    });

    expect(evidence.payloads('model.called')).toHaveLength(model.calls.length);
  });
});

describe('unpriced models under cost caps', () => {
  const adapter = (provider = 'scripted') => new ScriptedAdapter([{ text: 'answer', costUsd: 0 }], provider);

  function unpricedNode() {
    const node = adapterNode('a');
    return { ...node, manifest: { ...node.manifest, model: { ...node.manifest.model, provider: 'openai', modelId: 'gpt-unpriced' } } };
  }

  it('blocks an adapter node before the provider is called', async () => {
    const scripted = adapter('*');
    const harness = buildExecutorHarness({ modelAdapter: scripted, costCap: ledgerCap(5) });

    const trace = await harness.executor.execute('hash', buildManifest([unpricedNode()]), { executionId: 'e1', inputs: {}, organizationId: HARNESS_ORG });

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['a']?.error).toContain('no verified price for gpt-unpriced; cost caps cannot be enforced');
    expect(scripted.requests).toHaveLength(0);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('blocks a tool node before the model is called', async () => {
    const model = new ScriptedModel([textTurn('never reached')]);
    const { registry, authorizer } = buildToolRegistry([buildTool('lookup')]);
    // An adapter keeps execute() from building a real OpenAI-backed graph up front.
    const harness = buildExecutorHarness({ modelFactory: () => model, modelAdapter: adapter('unused'), costCap: ledgerCap(5), costOrgId: 'org-1' });

    const trace = await harness.executor.execute('hash', buildManifest([toolNode('gpt-unpriced', 'openai')]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    });

    expect(trace.nodeResults['n1']?.error).toContain('no verified price for gpt-unpriced');
    expect(model.calls).toHaveLength(0);
  });

  it('runs the node when unpriced models are explicitly allowed', async () => {
    const scripted = adapter('*');
    const harness = buildExecutorHarness({
      config: buildTestConfig({ allowUnpricedModels: true }),
      modelAdapter: scripted,
      costCap: ledgerCap(5),
      costOrgId: 'org-1',
    });

    const trace = await harness.executor.execute('hash', buildManifest([unpricedNode()]), { executionId: 'e1', inputs: {} });

    expect(trace.status).toBe('completed');
    expect(trace.nodeResults['a']?.output).toBe('answer');
  });

  it('does not block simulated or scripted models', async () => {
    const harness = buildExecutorHarness({ modelAdapter: adapter(), costCap: ledgerCap(5), costOrgId: 'org-1' });

    const trace = await harness.executor.execute('hash', buildManifest([adapterNode('a')]), { executionId: 'e1', inputs: {} });

    expect(trace.status).toBe('completed');
  });

  it('books what a rejected answer was billed against the trace and the cost ledger', async () => {
    const costCap = ledgerCap(5);
    const billed = new ProviderError({ provider: 'scripted', kind: 'truncated', message: 'stopped early', billed: { costUsd: 0.04, promptTokens: 300, completionTokens: 900 } });
    const harness = buildExecutorHarness({ modelAdapter: new ScriptedAdapter([billed]), costCap, costOrgId: 'org-1' });

    const trace = await harness.executor.execute('hash', buildManifest([adapterNode('a')]), { executionId: 'e1', inputs: {} });

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['a']).toMatchObject({ status: 'failed', costUsd: 0.04, totalTokens: 1200 });
    expect(trace.totalCost).toBeCloseTo(0.04, 9);
    expect(costCap.ledger.todayUsed('org-1')).toBeCloseTo(0.04, 9);
  });
});
