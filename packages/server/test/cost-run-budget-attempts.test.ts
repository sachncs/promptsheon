import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { CostLimitConfig } from '../src/hardening/cost-caps.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest } from './helpers/manifest.js';
import { ScriptedAdapter } from './helpers/scripted-adapter.js';
import type { ModelAdapter, ModelResponse } from '../src/application/execution-ports.js';
import { MemoryCheckpoints, adapterNode, buildExecutorHarness } from './helpers/executor-harness.js';

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function caps(): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
}

/** A node priced as claude-haiku-5-5 whose worst-case estimate is about $0.0005 (1000 output tokens). */
function pricedNode() {
  const node = adapterNode('n1');
  return { ...node, manifest: { ...node.manifest, model: { ...node.manifest.model, modelId: 'claude-haiku-5-5', maxTokens: 1000 } } };
}

const MAX_COST_USD = 0.001;

describe('run budget across attempts', () => {
  it('refuses a retry before its first model call once earlier attempts spent the budget', async () => {
    const costCap = caps();
    const checkpoints = new MemoryCheckpoints();
    const manifest = buildManifest([pricedNode()]);
    const options = { executionId: 'run-1', inputs: {}, organizationId: 'org-1', checkpoints, maxCostUsd: MAX_COST_USD };
    const overloaded = new ProviderError({
      provider: 'scripted', kind: 'server_error', message: 'upstream 503', statusCode: 503,
      billed: { costUsd: 0.0006, promptTokens: 1, completionTokens: 1 },
    });
    const firstAdapter = new ScriptedAdapter([overloaded]);
    const first = await buildExecutorHarness({ modelAdapter: firstAdapter, costCap }).executor.execute('hash', manifest, options);
    expect(first).toMatchObject({ status: 'failed', retryable: true, totalCost: 0.0006 });

    const secondAdapter = new ScriptedAdapter([{ text: 'answer', costUsd: 0.0005 }]);
    const second = await buildExecutorHarness({ modelAdapter: secondAdapter, costCap }).executor.execute('hash', manifest, options);

    expect(secondAdapter.requests).toHaveLength(0);
    expect(second.status).toBe('failed');
    expect(second.nodeResults['n1']?.error).toContain('run budget');
    expect(second.totalCost).toBeCloseTo(0.0006, 9);
  });

  it('keeps the spend of failed attempts on the node once it completes', async () => {
    const checkpoints = new MemoryCheckpoints();
    const manifest = buildManifest([pricedNode()]);
    const options = { executionId: 'run-2', inputs: {}, organizationId: 'org-1', checkpoints };
    const failing = new ProviderError({ provider: 'scripted', kind: 'server_error', message: '503', billed: { costUsd: 0.0002, promptTokens: 1, completionTokens: 1 } });
    await buildExecutorHarness({ modelAdapter: new ScriptedAdapter([failing]), costCap: caps() }).executor.execute('hash', manifest, options);

    const retry = await buildExecutorHarness({ modelAdapter: new ScriptedAdapter([{ text: 'ok', costUsd: 0.0001 }]), costCap: caps() }).executor.execute('hash', manifest, options);

    expect(retry.status).toBe('completed');
    expect(retry.totalCost).toBeCloseTo(0.0003, 9);
    expect(checkpoints.list('run-2').find((step) => step.stepId === 'n1')?.metadata['costUsd']).toBeCloseTo(0.0003, 9);
  });

  it('keeps the spend of a node cancelled mid-call for the resumed attempt', async () => {
    const checkpoints = new MemoryCheckpoints();
    const manifest = buildManifest([pricedNode()]);
    const controller = new AbortController();
    // A worker shutdown aborts the run while the provider answer, already billed, is being rejected.
    const cancelledMidCall: ModelAdapter = {
      provider: 'scripted',
      invoke: async (): Promise<ModelResponse> => {
        controller.abort();
        throw new ProviderError({ provider: 'scripted', kind: 'server_error', message: '503', billed: { costUsd: 0.0002, promptTokens: 1, completionTokens: 1 } });
      },
    };
    const options = { executionId: 'run-3', inputs: {}, organizationId: 'org-1', checkpoints };
    const cancelled = await buildExecutorHarness({ modelAdapter: cancelledMidCall, costCap: caps() }).executor.execute('hash', manifest, { ...options, signal: controller.signal });
    expect(cancelled).toMatchObject({ status: 'cancelled', totalCost: 0.0002 });

    const resumed = await buildExecutorHarness({ modelAdapter: new ScriptedAdapter([{ text: 'ok', costUsd: 0.0001 }]), costCap: caps() }).executor.execute('hash', manifest, options);

    expect(resumed.status).toBe('completed');
    expect(resumed.totalCost).toBeCloseTo(0.0003, 9);
  });
});
