import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CostLimitConfig } from '../src/hardening/cost-caps.js';
import { estimateCallCostUsd } from '../src/hardening/cost-caps.js';
import { DEFAULT_MAX_TURNS } from '../src/agents/executor/executor.js';
import { buildNodePrompt } from '../src/agents/executor/prompt.js';
import { computeCostUsd, type TokenUsage } from '../src/llm/pricing.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { UnsupportedProviderError } from '../src/agents/model.js';
import {
  HARNESS_ORG, RecordingEvidence, buildExecutorHarness, buildTool, buildToolRegistry, claudeAdapter, claudeDeps, claudeNode, withTool,
} from './helpers/executor-harness.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';

/** Instructions that keep Claude calling the tool until something stops the loop. */
const LOOP_FOREVER = 'You have a lookup tool. Call lookup with i set to 0. Every time you receive a result, call lookup again with i increased by one. '
  + 'Make exactly one tool call per turn. Never stop calling lookup and never reply with text.';
const LOOKUP_TWICE_THEN_DONE = 'You have a lookup tool. Call lookup with i set to 0, then, after its result, with i set to 1. '
  + 'Make exactly one tool call per turn. After the second result, reply with exactly: done';
/** Output budget of the looping node: room for Claude's brief thinking and one tool call. */
const LOOP_MAX_TOKENS = 512;
const I_SCHEMA = { type: 'object', properties: { i: { type: 'integer' } }, required: ['i'] };

/** Prompt tokens above which claude-haiku-5-5 bills a request at its long-prompt rates. */
const LONG_PROMPT_THRESHOLD = 100_000;
/**
 * About 56k tokens of reference text (Claude counts this sentence as 36
 * tokens): one request stays below the long-prompt threshold, the two
 * requests of a one-tool loop together pass it.
 */
const REFERENCE_TEXT = 'The quick brown fox jumps over the lazy dog. '.repeat(3_100);

function toolNode(systemPrompt: string, maxTokens = LOOP_MAX_TOKENS) {
  return withTool(claudeNode('n1', systemPrompt, { maxTokens }), 'lookup');
}

/** What the executor reserves for one call of `node` before it runs: its prompt plus its full output budget. */
function callEstimateUsd(node: ReturnType<typeof toolNode>): number {
  return estimateCallCostUsd(CLAUDE_MODEL_ID, buildNodePrompt(node, '{}', []).length, node.manifest.model.maxTokens ?? 0);
}

/** A cap with room for about two estimated calls, rounded so it reads cleanly in refusal messages. */
function twoCallCap(node: ReturnType<typeof toolNode>): number {
  return Number((callEstimateUsd(node) * 2).toPrecision(2));
}

/** USD and tokens of each model call, as the executor recorded them in evidence. */
interface ModelCall {
  costUsd: number;
  promptTokens: number;
  completionTokens: number;
  /** The call's usage as the provider bills it: plain input, cache reads and cache writes priced apart. */
  usage: Required<TokenUsage>;
}

function modelCalls(evidence: RecordingEvidence): ModelCall[] {
  return evidence.payloads('model.called').map((call) => {
    const cacheReadInputTokens = Number(call['cacheReadTokens']);
    const cacheWriteInputTokens = Number(call['cacheWriteTokens']);
    return {
      costUsd: Number(call['costUsd']),
      promptTokens: Number(call['promptTokens']),
      completionTokens: Number(call['completionTokens']),
      usage: {
        inputTokens: Number(call['promptTokens']) - cacheReadInputTokens - cacheWriteInputTokens,
        outputTokens: Number(call['completionTokens']),
        cacheReadInputTokens,
        cacheWriteInputTokens,
      },
    };
  });
}

/** The usage of several calls billed as if they were one. */
function combined(calls: ModelCall[]): Required<TokenUsage> {
  return {
    inputTokens: sum(calls.map((call) => call.usage.inputTokens)),
    outputTokens: sum(calls.map((call) => call.usage.outputTokens)),
    cacheReadInputTokens: sum(calls.map((call) => call.usage.cacheReadInputTokens)),
    cacheWriteInputTokens: sum(calls.map((call) => call.usage.cacheWriteInputTokens)),
  };
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

let replay: ClaudeReplay;
beforeEach(async () => { replay = await startClaude('executor-tool-loop-spend'); });
afterEach(async () => { await replay.close(); });

const openDbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function ledgerCap(perInvocationUsd: number, orgDailyUsd = 100): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd, orgDailyUsd, capabilityDailyUsd: 100, ledger: new SqliteCostLedger(db) };
}

async function runLoop(node: ReturnType<typeof toolNode>, costCap?: CostLimitConfig, maxCostUsd?: number) {
  const { registry, authorizer } = buildToolRegistry([buildTool('lookup', () => 'ok', I_SCHEMA)]);
  const evidence = new RecordingEvidence();
  const harness = buildExecutorHarness({ ...claudeDeps(replay), evidence, ...(costCap ? { costCap, costOrgId: 'org-1' } : {}) });
  const trace = await harness.executor.execute('hash', buildManifest([node]), {
    executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
  });
  return { trace, harness, calls: modelCalls(evidence) };
}

describe('tool-loop spend control', () => {
  it('stops a looping tool node once the per-invocation cap would be exceeded and books the spend', async () => {
    const node = toolNode(LOOP_FOREVER);
    const cap = twoCallCap(node);
    const costCap = ledgerCap(cap);

    const { trace, harness, calls } = await runLoop(node, costCap);

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain(`cost-cap: per-invocation $${cap} exceeded`);
    expect(replay.requests.length).toBeGreaterThanOrEqual(2);
    expect(replay.requests.length).toBeLessThan(DEFAULT_MAX_TURNS);
    // The refused call would have passed the cap; the last call made would not have.
    const spent = sum(calls.map((call) => call.costUsd));
    expect(spent + callEstimateUsd(node)).toBeGreaterThan(cap);
    expect(spent - (calls.at(-1)?.costUsd ?? 0) + callEstimateUsd(node)).toBeLessThanOrEqual(cap);
    expect(trace.nodeResults['n1']?.costUsd).toBeCloseTo(spent, 12);
    expect(costCap.ledger.todayUsed('org-1')).toBeCloseTo(spent, 12);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('refuses a later call when the daily cap has no room for the loop so far', async () => {
    const node = toolNode(LOOP_FOREVER);
    const daily = twoCallCap(node);

    const { trace, harness } = await runLoop(node, ledgerCap(100, daily));

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain(`cost-cap: org-daily $${daily} exceeded`);
    expect(replay.requests.length).toBeGreaterThanOrEqual(2);
    expect(replay.requests.length).toBeLessThan(DEFAULT_MAX_TURNS);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('stops a tool loop at the run budget, below every cost cap', async () => {
    const node = toolNode(LOOP_FOREVER);
    const budget = twoCallCap(node);

    const { trace, harness, calls } = await runLoop(node, ledgerCap(100), budget);

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain(`run budget $${budget} exceeded in the tool loop`);
    expect(replay.requests.length).toBeGreaterThanOrEqual(2);
    expect(replay.requests.length).toBeLessThan(DEFAULT_MAX_TURNS);
    // Every call is refused unless the spend so far plus its estimate fits, and Claude bills less than estimated.
    expect(trace.totalCost).toBeCloseTo(sum(calls.map((call) => call.costUsd)), 12);
    expect(trace.totalCost).toBeLessThanOrEqual(budget);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('refuses a node whose estimate alone exceeds the run budget, before the model is called', async () => {
    const { trace } = await runLoop(toolNode(LOOP_FOREVER), ledgerCap(100), 0.000_001);

    expect(trace.nodeResults['n1']?.error).toContain('run budget $0.000001 exceeded before the node');
    expect(replay.requests).toHaveLength(0);
    expect(trace.totalCost).toBe(0);
  });

  it('prices each call of a loop on its own, not the loop total at the long-prompt tier', async () => {
    const node = toolNode(
      'You have a lookup tool. Call lookup once with i set to 0. After its result, reply with exactly: done\n\n'
        + `Reference text, which needs no action:\n${REFERENCE_TEXT}`,
    );

    const costCap = ledgerCap(0.5);
    const { trace, calls } = await runLoop(node, costCap);

    expect(trace.status).toBe('completed');
    expect(calls).toHaveLength(2);
    // No single call passes the long-prompt threshold, the loop together does.
    for (const call of calls) expect(call.promptTokens).toBeLessThan(LONG_PROMPT_THRESHOLD);
    expect(sum(calls.map((call) => call.promptTokens))).toBeGreaterThan(LONG_PROMPT_THRESHOLD);
    // The second call re-sends the first turn, which it reads from the prompt cache.
    expect(calls[0]?.usage.cacheWriteInputTokens).toBeGreaterThan(0);
    expect(calls[1]?.usage.cacheReadInputTokens).toBeGreaterThan(0);
    const loopUsage = combined(calls);
    const perCallUsd = sum(calls.map((call) => computeCostUsd(CLAUDE_MODEL_ID, call.usage) ?? Number.NaN));
    expect(trace.nodeResults['n1']?.costUsd).toBeCloseTo(perCallUsd, 12);
    expect(perCallUsd).toBeLessThan(computeCostUsd(CLAUDE_MODEL_ID, loopUsage) ?? 0);
    // The ledger keeps the loop's prompt-token split, which the cache report is read from.
    const promptTokens = sum(calls.map((call) => call.promptTokens));
    expect((costCap.ledger as SqliteCostLedger).cacheUsage('org-1', 60_000)).toEqual([expect.objectContaining({
      calls: 1,
      promptTokens,
      cacheReadTokens: loopUsage.cacheReadInputTokens,
      cacheWriteTokens: loopUsage.cacheWriteInputTokens,
      hitRate: loopUsage.cacheReadInputTokens / promptTokens,
    })]);
  });

  it('lets a loop that stays within the caps finish', async () => {
    const { trace } = await runLoop(toolNode(LOOKUP_TWICE_THEN_DONE), ledgerCap(0.5));

    expect(trace.status).toBe('completed');
    expect(trace.nodeResults['n1']?.output).toMatch(/done/i);
    expect(replay.requests).toHaveLength(3);
  });

  it('fails a node whose model keeps calling tools after the default turn cap', async () => {
    const { trace } = await runLoop(toolNode(LOOP_FOREVER));

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain(`turn limit of ${DEFAULT_MAX_TURNS}`);
    expect(replay.requests).toHaveLength(DEFAULT_MAX_TURNS);
  });
});

describe('tool-loop model evidence', () => {
  it('records one model.called entry per model call with its own tokens and cost', async () => {
    const evidence = new RecordingEvidence();
    const { registry, authorizer } = buildToolRegistry([buildTool('lookup', () => 'ok', I_SCHEMA)]);
    const { executor } = buildExecutorHarness({ ...claudeDeps(replay), evidence });

    const trace = await executor.execute('hash', buildManifest([toolNode(LOOKUP_TWICE_THEN_DONE)]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    });

    const calls = evidence.payloads('model.called');
    const priced = modelCalls(evidence);
    expect(calls).toHaveLength(replay.requests.length);
    // Each entry carries one call's usage: summed, they make up the node's total rather than exceeding it.
    expect(sum(calls.map((call) => Number(call['promptTokens']) + Number(call['completionTokens'])))).toBe(trace.totalTokens);
    for (const call of priced) expect(call.costUsd).toBeCloseTo(computeCostUsd(CLAUDE_MODEL_ID, call.usage) ?? Number.NaN, 12);
    expect(calls.at(-1)).toMatchObject({ provider: 'anthropic', model: CLAUDE_MODEL_ID, outputLength: trace.nodeResults['n1']?.output.length });
    expect(calls.at(-1)?.['latencyMs']).toBeGreaterThanOrEqual(0);
  });

  it('records nothing for a model call the spend guard cancelled', async () => {
    const node = toolNode(LOOP_FOREVER);
    const { trace, calls } = await runLoop(node, ledgerCap(twoCallCap(node)));

    expect(trace.nodeResults['n1']?.error).toContain('cost-cap');
    expect(calls).toHaveLength(replay.requests.length);
  });
});

describe('unpriced models under cost caps', () => {
  function unpricedNode(withLookup: boolean) {
    const node = claudeNode('n1', 'Whatever the user input is, reply with exactly the single word: answer. Do not call any tool.');
    const unpriced = { ...node, manifest: { ...node.manifest, model: { ...node.manifest.model, provider: 'openai', modelId: 'gpt-unpriced' } } };
    return withLookup ? withTool(unpriced, 'lookup') : unpriced;
  }

  it('blocks an adapter node before the provider is called', async () => {
    const harness = buildExecutorHarness({ modelAdapter: claudeAdapter(replay, '*'), costCap: ledgerCap(5) });

    const trace = await harness.executor.execute('hash', buildManifest([unpricedNode(false)]), { executionId: 'e1', inputs: {}, organizationId: HARNESS_ORG });

    expect(trace.status).toBe('failed');
    expect(trace.nodeResults['n1']?.error).toContain('no verified price for gpt-unpriced; cost caps cannot be enforced');
    expect(replay.requests).toHaveLength(0);
    expect(harness.kinds()).toContain('cost_cap_blocked');
  });

  it('blocks a tool node before the model is called', async () => {
    const { registry, authorizer } = buildToolRegistry([buildTool('lookup')]);
    // An adapter keeps execute() from building a real OpenAI-backed graph up front.
    const harness = buildExecutorHarness({ ...claudeDeps(replay), modelAdapter: claudeAdapter(replay, 'unused'), costCap: ledgerCap(5), costOrgId: 'org-1' });

    const trace = await harness.executor.execute('hash', buildManifest([unpricedNode(true)]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    });

    expect(trace.nodeResults['n1']?.error).toContain('no verified price for gpt-unpriced');
    expect(replay.requests).toHaveLength(0);
  });

  it('runs the node when unpriced models are explicitly allowed', async () => {
    const { registry, authorizer } = buildToolRegistry([buildTool('lookup')]);
    // The node names an unpriced OpenAI model; the model the executor runs it on is Claude.
    const deps = claudeDeps(replay);
    const harness = buildExecutorHarness({
      ...deps,
      config: { ...deps.config, llm: { ...deps.config.llm, allowUnpricedModels: true } },
      modelAdapter: claudeAdapter(replay, 'unused'),
      costCap: ledgerCap(5),
      costOrgId: 'org-1',
    });

    const trace = await harness.executor.execute('hash', buildManifest([unpricedNode(true)]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    });

    expect(trace.status).toBe('completed');
    expect(trace.nodeResults['n1']?.output.trim()).toMatch(/^answer\.?$/i);
    expect(replay.requests).toHaveLength(1);
  });

  it('refuses the retired simulated provider before any model call', async () => {
    const harness = buildExecutorHarness({ ...claudeDeps(replay), costCap: ledgerCap(5), costOrgId: 'org-1' });
    const base = buildSubCapability('a');
    const simulated = { ...base, manifest: { ...base.manifest, model: { ...base.manifest.model, provider: 'simulated', modelId: 'promptsheon-simulator' } } };

    await expect(harness.executor.execute('hash', buildManifest([simulated]), { executionId: 'e1', inputs: {}, organizationId: 'org-1' }))
      .rejects.toThrow(UnsupportedProviderError);
    expect(replay.requests).toHaveLength(0);
  });

  it('books what a rejected answer was billed against the trace and the cost ledger', async () => {
    const costCap = ledgerCap(5);
    const truncatedTokens = 3;
    // Three output tokens cannot hold a poem: Claude stops on max_tokens and bills the call.
    const node = claudeNode('a', 'Write a four-line poem about the sea.', { maxTokens: truncatedTokens });
    const harness = buildExecutorHarness({ modelAdapter: claudeAdapter(replay), costCap, costOrgId: 'org-1' });

    const trace = await harness.executor.execute('hash', buildManifest([node]), { executionId: 'e1', inputs: {} });

    const result = trace.nodeResults['a'];
    expect(trace.status).toBe('failed');
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('stopped before finishing (max_tokens)') });
    const billedUsd = computeCostUsd(CLAUDE_MODEL_ID, { inputTokens: (result?.totalTokens ?? 0) - truncatedTokens, outputTokens: truncatedTokens }) ?? Number.NaN;
    expect(result?.costUsd).toBeGreaterThan(0);
    expect(result?.costUsd).toBeCloseTo(billedUsd, 12);
    expect(trace.totalCost).toBeCloseTo(billedUsd, 12);
    expect(costCap.ledger.todayUsed('org-1')).toBeCloseTo(billedUsd, 12);
  });
});
