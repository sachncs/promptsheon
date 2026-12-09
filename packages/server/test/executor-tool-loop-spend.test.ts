import { afterEach, describe, expect, it } from 'vitest';
import type { CostLimitConfig } from '../src/hardening/cost-caps.js';
import { DEFAULT_MAX_TURNS } from '../src/agents/executor/executor.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';
import { ScriptedModel, textTurn, toolUseTurn, type ScriptedTurn } from './helpers/scripted-model.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { buildExecutorHarness, buildTool, buildToolRegistry, withTool } from './helpers/executor-harness.js';

/** 20k input tokens on claude-haiku-5-5 cost $0.002; a few turns stay below its long-prompt tier. */
const TURN_USAGE = { inputTokens: 20_000, outputTokens: 0 };

function loopingTurns(count: number): ScriptedTurn[] {
  return Array.from({ length: count }, (_, i) => ({ ...toolUseTurn('lookup', { i }, `tu-${i}`), usage: TURN_USAGE }));
}

function toolNode(modelId: string) {
  const node = withTool(buildSubCapability('n1'), 'lookup');
  return { ...node, manifest: { ...node.manifest, model: { ...node.manifest.model, modelId, maxTokens: 1000 } } };
}

const openDbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function ledgerCap(perInvocationUsd: number, orgDailyUsd = 100): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd, orgDailyUsd, capabilityDailyUsd: 100, ledger: new SqliteCostLedger(db) };
}

async function runLoop(model: ScriptedModel, costCap?: CostLimitConfig) {
  const { registry, authorizer } = buildToolRegistry([buildTool('lookup')]);
  const harness = buildExecutorHarness({ modelFactory: () => model, ...(costCap ? { costCap, costOrgId: 'org-1' } : {}) });
  const trace = await harness.executor.execute('hash', buildManifest([toolNode('claude-haiku-5-5')]), {
    executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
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
