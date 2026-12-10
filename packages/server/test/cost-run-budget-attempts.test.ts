import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { SubCapabilityManifest } from '@promptsheon/shared';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { buildNodePrompt } from '../src/agents/executor/prompt.js';
import { RouterModelAdapter } from '../src/application/provider-adapters.js';
import { estimateCallCostUsd, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { LlmRouter, type LlmCompleteResult } from '../src/llm/router.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';
import { MemoryCheckpoints, buildExecutorHarness } from './helpers/executor-harness.js';

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

let replay: ClaudeReplay;
beforeAll(async () => { replay = await startClaude('cost-run-budget-attempts'); });
afterAll(async () => { await replay.close(); });

function caps(): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
}

/** Output limit too small for the answer, so Claude stops on `max_tokens` and the billed answer is rejected. */
const TRUNCATING_MAX_TOKENS = 8;
/** Output limit the whole answer fits in. */
const COMPLETE_MAX_TOKENS = 128;
const NODE_PROMPT = 'Count from 1 to 20, separated by single spaces. Reply with the numbers only.';
const INPUTS = {};

/** A Claude node whose prompt needs more than {@link TRUNCATING_MAX_TOKENS} output tokens. */
function countingNode(maxTokens: number): SubCapabilityManifest {
  const node = buildSubCapability('n1');
  return {
    ...node,
    manifest: {
      ...node.manifest,
      prompt: { systemPrompt: NODE_PROMPT, userTemplate: '{{input}}' },
      model: { provider: 'anthropic', modelId: CLAUDE_MODEL_ID, temperature: 0, maxTokens },
    },
  };
}

function countingManifest(maxTokens: number) {
  // A generous wall-clock budget so recording against the live API never times out.
  return buildManifest([countingNode(maxTokens)], [], { runtime: { ...buildManifest([]).runtime, totalTimeoutMs: 30_000 } });
}

/**
 * The production router adapter, sending to the suite's replay endpoint.
 * Retries are off so a failure is seen exactly once; `onAnswer` observes each
 * answer Claude returned before the adapter judges it.
 */
function claudeAdapter(onAnswer: (answer: LlmCompleteResult) => void = () => undefined): RouterModelAdapter {
  const router = new LlmRouter(undefined, undefined, undefined, { retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });
  return new RouterModelAdapter({
    complete: async (request) => {
      const answer = await router.complete({ ...request, baseUrl: replay.url, apiKey: 'replayed' });
      onAnswer(answer);
      return answer;
    },
  });
}

describe('run budget across attempts', () => {
  it('refuses a retry before its first model call once earlier attempts spent the budget', async () => {
    const costCap = caps();
    const checkpoints = new MemoryCheckpoints();
    const manifest = countingManifest(TRUNCATING_MAX_TOKENS);
    // Room for one call's worst case, but not for a second call on top of a billed first one.
    const prompt = buildNodePrompt(countingNode(TRUNCATING_MAX_TOKENS), JSON.stringify(INPUTS), []);
    const estimate = estimateCallCostUsd(CLAUDE_MODEL_ID, prompt.length, TRUNCATING_MAX_TOKENS);
    const options = { executionId: 'run-1', inputs: INPUTS, organizationId: 'org-1', checkpoints, maxCostUsd: estimate * 1.5 };

    const first = await buildExecutorHarness({ modelAdapter: claudeAdapter(), costCap }).executor.execute('hash', manifest, options);
    expect(first.status).toBe('failed');
    expect(first.nodeResults['n1']?.error).toContain('stopped before finishing');
    expect(first.totalCost).toBeGreaterThan(estimate * 0.5);

    const requestsBefore = replay.requests.length;
    const second = await buildExecutorHarness({ modelAdapter: claudeAdapter(), costCap }).executor.execute('hash', manifest, options);

    expect(replay.requests).toHaveLength(requestsBefore);
    expect(second.status).toBe('failed');
    expect(second.nodeResults['n1']?.error).toContain('run budget');
    expect(second.totalCost).toBeCloseTo(first.totalCost, 12);
  });

  it('keeps the spend of failed attempts on the node once it completes', async () => {
    const checkpoints = new MemoryCheckpoints();
    const options = { executionId: 'run-2', inputs: INPUTS, organizationId: 'org-1', checkpoints };
    const failed = await buildExecutorHarness({ modelAdapter: claudeAdapter(), costCap: caps() }).executor.execute('hash', countingManifest(TRUNCATING_MAX_TOKENS), options);
    expect(failed.status).toBe('failed');
    expect(failed.totalCost).toBeGreaterThan(0);

    // The operator raises the output limit the truncation asked for and retries the same run.
    const answers: LlmCompleteResult[] = [];
    const retry = await buildExecutorHarness({ modelAdapter: claudeAdapter((answer) => answers.push(answer)), costCap: caps() })
      .executor.execute('hash', countingManifest(COMPLETE_MAX_TOKENS), options);

    expect(retry.status).toBe('completed');
    expect(answers).toHaveLength(1);
    const expected = failed.totalCost + answers[0]!.costUsd;
    expect(retry.totalCost).toBeCloseTo(expected, 12);
    expect(checkpoints.list('run-2').find((step) => step.stepId === 'n1')?.metadata['costUsd']).toBeCloseTo(expected, 12);
  });

  it('keeps the spend of a node cancelled mid-call for the resumed attempt', async () => {
    const checkpoints = new MemoryCheckpoints();
    const manifest = countingManifest(COMPLETE_MAX_TOKENS);
    const controller = new AbortController();
    const options = { executionId: 'run-3', inputs: INPUTS, organizationId: 'org-1', checkpoints };
    // A worker shutdown aborts the run just after Claude's answer, already billed, arrived.
    const answers: LlmCompleteResult[] = [];
    const cancelledMidCall = claudeAdapter((answer) => {
      answers.push(answer);
      controller.abort();
    });
    const cancelled = await buildExecutorHarness({ modelAdapter: cancelledMidCall, costCap: caps() }).executor.execute('hash', manifest, { ...options, signal: controller.signal });
    expect(cancelled.status).toBe('cancelled');
    expect(answers).toHaveLength(1);
    expect(cancelled.totalCost).toBeCloseTo(answers[0]!.costUsd, 12);
    expect(cancelled.totalCost).toBeGreaterThan(0);

    const resumed = await buildExecutorHarness({ modelAdapter: claudeAdapter(), costCap: caps() }).executor.execute('hash', manifest, options);

    expect(resumed.status).toBe('completed');
    // The resumed call sends the same request, so it is billed the same again.
    expect(resumed.totalCost).toBeCloseTo(cancelled.totalCost * 2, 12);
  });
});
