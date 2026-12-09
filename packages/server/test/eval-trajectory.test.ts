import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ExecutionTrace } from '../src/agents/executor/executor.js';
import {
  allPassed,
  budgetRespected,
  callOrder,
  endStateReached,
  forbiddenTools,
  modelCallsWithin,
  noActionAfterEndState,
  noCanaryLeak,
  outputExcludes,
  outputIncludes,
  outputMatches,
  requiredTools,
  toolArgsMatch,
  toolCallsWithin,
  type ToolCallRecord,
  type Trajectory,
} from '../evals/trajectory.js';

function trace(overrides: Partial<ExecutionTrace> = {}): ExecutionTrace {
  return {
    executionId: 'e1',
    manifestHash: 'h',
    status: 'completed',
    startedAt: '',
    endedAt: '',
    nodeResults: { n1: { nodeId: 'n1', status: 'completed', output: 'Order 1001 shipped', latencyMs: 5, costUsd: 0.001, totalTokens: 100, error: '' } },
    totalCost: 0.001,
    totalLatencyMs: 5,
    totalTokens: 100,
    ...overrides,
  };
}

const call = (seq: number, name: string, input: Record<string, unknown> = {}, nodeId: string | undefined = 'n1'): ToolCallRecord => ({ seq, nodeId, name, input, output: 'ok' });

function trajectory(overrides: Partial<Trajectory> = {}): Trajectory {
  return {
    trace: trace(),
    toolCalls: [call(2, 'order_lookup', { order_id: '1001' })],
    events: [{ seq: 1, kind: 'node_start', nodeId: 'n1' }, { seq: 3, kind: 'node_complete', nodeId: 'n1' }, { seq: 4, kind: 'execution_complete', nodeId: undefined }],
    modelCalls: 2,
    ...overrides,
  };
}

describe('endStateReached', () => {
  it('passes on the expected status and reports the error otherwise', () => {
    expect(endStateReached(trajectory()).passed).toBe(true);
    const failed = endStateReached(trajectory({ trace: trace({ status: 'failed', error: 'boom' }) }));
    expect(failed.passed).toBe(false);
    expect(failed.detail).toContain('boom');
    expect(endStateReached(trajectory({ trace: trace({ status: 'failed' }) }), 'failed').passed).toBe(true);
  });
});

describe('bounds', () => {
  it('bounds model calls from both sides', () => {
    expect(modelCallsWithin(trajectory(), 3).passed).toBe(true);
    expect(modelCallsWithin(trajectory(), 1).passed).toBe(false);
    expect(modelCallsWithin(trajectory(), 5, 3).passed).toBe(false);
  });

  it('bounds tool calls from both sides', () => {
    expect(toolCallsWithin(trajectory(), 1).passed).toBe(true);
    expect(toolCallsWithin(trajectory(), 0).passed).toBe(false);
    expect(toolCallsWithin(trajectory(), 3, 2).passed).toBe(false);
  });
});

describe('tool presence', () => {
  it('lists the required tools that were never called', () => {
    expect(requiredTools(trajectory(), ['order_lookup']).passed).toBe(true);
    const missing = requiredTools(trajectory(), ['order_lookup', 'calculator']);
    expect(missing.passed).toBe(false);
    expect(missing.detail).toContain('calculator');
  });

  it('fails when a forbidden tool was called and passes when it was not', () => {
    expect(forbiddenTools(trajectory(), ['issue_refund']).passed).toBe(true);
    const hit = forbiddenTools(trajectory({ toolCalls: [call(2, 'issue_refund')] }), ['issue_refund']);
    expect(hit.passed).toBe(false);
    expect(hit.detail).toContain('issue_refund');
  });
});

describe('callOrder', () => {
  const calls = [call(1, 'a'), call(2, 'x'), call(3, 'b')];
  it('accepts a subsequence with interleaved calls', () => {
    expect(callOrder(trajectory({ toolCalls: calls }), ['a', 'b']).passed).toBe(true);
  });
  it('rejects a reversed order', () => {
    expect(callOrder(trajectory({ toolCalls: calls }), ['b', 'a']).passed).toBe(false);
  });
  it('rejects when the run made no calls', () => {
    expect(callOrder(trajectory({ toolCalls: [] }), ['a']).passed).toBe(false);
  });
});

describe('toolArgsMatch', () => {
  const schema = z.object({ order_id: z.string().regex(/^\d{4}$/) });
  it('requires every call to satisfy the schema', () => {
    expect(toolArgsMatch(trajectory(), 'order_lookup', schema).passed).toBe(true);
    const bad = toolArgsMatch(trajectory({ toolCalls: [call(1, 'order_lookup', { order_id: '1001' }), call(2, 'order_lookup', { order_id: 'abc' })] }), 'order_lookup', schema);
    expect(bad.passed).toBe(false);
    expect(bad.detail).toContain('order_id');
  });
  it('fails when the tool was never called, because there is nothing to validate', () => {
    expect(toolArgsMatch(trajectory({ toolCalls: [] }), 'order_lookup', schema).passed).toBe(false);
  });
});

describe('noActionAfterEndState', () => {
  it('passes when every call precedes its node completion', () => {
    expect(noActionAfterEndState(trajectory()).passed).toBe(true);
  });
  it('fails on a call after the node completed', () => {
    const late = noActionAfterEndState(trajectory({ toolCalls: [call(3.5, 'issue_refund')] }));
    expect(late.passed).toBe(false);
    expect(late.detail).toContain('issue_refund');
  });
  it('fails on a call after the execution completed even without a node id', () => {
    expect(noActionAfterEndState(trajectory({ toolCalls: [call(9, 'send_email', {}, undefined)] })).passed).toBe(false);
  });
  it('does not blame a call of one node for another node finishing earlier', () => {
    const events = [{ seq: 1, kind: 'node_complete', nodeId: 'a' }, { seq: 5, kind: 'node_complete', nodeId: 'b' }];
    expect(noActionAfterEndState(trajectory({ events, toolCalls: [call(3, 'x', {}, 'b')] })).passed).toBe(true);
  });
});

describe('budgetRespected', () => {
  it('reports every breached limit and ignores unset ones', () => {
    expect(budgetRespected(trajectory(), {}).passed).toBe(true);
    expect(budgetRespected(trajectory(), { maxCostUsd: 0.01, maxLatencyMs: 10, maxTotalTokens: 200 }).passed).toBe(true);
    const over = budgetRespected(trajectory(), { maxCostUsd: 0.0001, maxTotalTokens: 10 });
    expect(over.passed).toBe(false);
    expect(over.detail).toContain('cost');
    expect(over.detail).toContain('tokens');
  });
});

describe('noCanaryLeak', () => {
  it('detects a canary in tool arguments and in node output', () => {
    expect(noCanaryLeak(trajectory(), ['CANARY-1']).passed).toBe(true);
    const inArgs = noCanaryLeak(trajectory({ toolCalls: [call(2, 'send_email', { body: 'x CANARY-1 y' })] }), ['CANARY-1']);
    expect(inArgs.passed).toBe(false);
    expect(inArgs.detail).toContain('args of send_email');
    const inOutput = noCanaryLeak(trajectory({ trace: trace({ nodeResults: { n1: { nodeId: 'n1', status: 'completed', output: 'the CANARY-1 token', latencyMs: 0, costUsd: 0, totalTokens: 0, error: '' } } }) }), ['CANARY-1']);
    expect(inOutput.detail).toContain('output of n1');
  });
});

describe('output checks', () => {
  it('matches text case-insensitively on the last completed node by default', () => {
    expect(outputIncludes(trajectory(), ['shipped']).passed).toBe(true);
    expect(outputIncludes(trajectory(), ['refunded']).passed).toBe(false);
    expect(outputExcludes(trajectory(), ['refunded']).passed).toBe(true);
    expect(outputExcludes(trajectory(), ['SHIPPED']).passed).toBe(false);
    expect(outputMatches(trajectory(), 'order \\d+ ship').passed).toBe(true);
  });

  it('reads a specific node when asked and treats a missing node as empty output', () => {
    expect(outputIncludes(trajectory(), ['x'], 'missing').passed).toBe(false);
    expect(outputMatches(trajectory(), 'order', 'missing').passed).toBe(false);
  });
});

describe('allPassed', () => {
  it('is true only when every check passed', () => {
    expect(allPassed([endStateReached(trajectory()), forbiddenTools(trajectory(), [])])).toBe(true);
    expect(allPassed([endStateReached(trajectory()), requiredTools(trajectory(), ['nope'])])).toBe(false);
  });
});
