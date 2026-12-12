import { describe, expect, it } from 'vitest';
import type { IntentSpec } from '@promptsheon/shared';
import type { z } from 'zod';
import { CriterionVerifier, outcomeChecks } from '../src/agents/intent/criterion-verifier.js';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/executor.js';
import { Steward, STEWARD_MAX_ATTEMPTS, type StewardProgressEvent, type StewardRunner } from '../src/application/steward.js';
import type { StructuredTransport } from '../src/evaluation/judge.js';

const SPEC: Pick<IntentSpec, 'criteria' | 'nonGoals' | 'budget'> = {
  criteria: [
    { id: 'c1', given: 'a refund request', when: 'the order is under 30 days old', then: 'the reply confirms the refund' },
    { id: 'c2', given: 'any request', when: 'the agent replies', then: 'the reply states the order number' },
  ],
  nonGoals: ['Promise a delivery date'],
  budget: { maxCostUsdPerRun: 0.1 },
};

/** Runner that answers each attempt with the next scripted output, recording what it was given. */
class ScriptedRunner implements StewardRunner {
  readonly calls: ExecuteOptions[] = [];
  constructor(private readonly outputs: Array<string | { fail: string }>, private readonly costUsd = 0.01) {}

  async execute(manifestHash: string, options: ExecuteOptions): Promise<ExecutionTrace> {
    this.calls.push(options);
    const scripted = this.outputs[this.calls.length - 1] ?? 'nothing';
    // Like the executor, a run that would spend past its budget is stopped.
    const next = this.costUsd > (options.maxCostUsd ?? Number.POSITIVE_INFINITY) ? { fail: 'run budget exceeded' } : scripted;
    const failed = typeof next !== 'string';
    return {
      executionId: options.executionId, manifestHash, status: failed ? 'failed' : 'completed', startedAt: '', endedAt: '',
      nodeResults: { root: { nodeId: 'root', status: failed ? 'failed' : 'completed', output: failed ? '' : next, latencyMs: 1, costUsd: this.costUsd, totalTokens: 1, error: failed ? next.fail : '' } },
      totalCost: failed ? 0 : this.costUsd, totalLatencyMs: 1, totalTokens: 1, ...(failed ? { error: next.fail } : {}),
    };
  }
}

/**
 * Verifier transport that meets a requirement when the result contains its
 * scripted keyword, charges each call, and records every payload it saw.
 */
function keywordTransport(keywords: Record<string, string>, costUsd: number, payloads: string[], onSpent: (cost: number) => void): StructuredTransport {
  const transport = async <T,>(_system: string, payload: string, schema: z.ZodType<T>): Promise<T> => {
    payloads.push(payload);
    onSpent(costUsd);
    const { requirement, result } = JSON.parse(payload) as { requirement: { statement: string }; result: string };
    const keyword = Object.entries(keywords).find(([statement]) => requirement.statement.includes(statement))?.[1];
    if (keyword === 'THROW') throw new Error('judge timed out');
    const met = keyword === undefined ? true : keyword.startsWith('!') ? !result.includes(keyword.slice(1)) : result.includes(keyword);
    return schema.parse({ met, evidence: met ? 'found' : `missing ${keyword}` });
  };
  return transport;
}

function stewardWith(runner: StewardRunner, keywords: Record<string, string>, verifyCostUsd = 0.001) {
  const payloads: string[] = [];
  const steward = new Steward({
    runner,
    verifierFor: (_org, onSpent) => new CriterionVerifier(keywordTransport(keywords, verifyCostUsd, payloads, onSpent)),
    verifyReserveUsdPerCheck: 0.001,
  });
  return { steward, payloads };
}

const task = (overrides: Partial<Parameters<Steward['deliver']>[0]> = {}) => ({
  organizationId: 'org-a', manifestHash: 'h', inputs: { message: 'Refund order 42 please' }, spec: SPEC, ...overrides,
});
const KEYWORDS = { 'confirms the refund': 'refund confirmed', 'order number': '#42', 'delivery date': '!will arrive' };

describe('steward', () => {
  it('turns every criterion and non-goal into a check', () => {
    expect(outcomeChecks(SPEC).map((check) => `${check.kind}:${check.id}`)).toEqual(['criterion:c1', 'criterion:c2', 'non-goal:non-goal-1']);
  });

  it('delivers a result only when every check is verified, and bills verification to the outcome', async () => {
    const runner = new ScriptedRunner(['Your refund confirmed for order #42.']);
    const { steward } = stewardWith(runner, KEYWORDS);
    const outcome = await steward.deliver(task());
    expect(outcome).toMatchObject({ status: 'delivered', output: 'Your refund confirmed for order #42.', missing: [] });
    expect(outcome.attempts).toHaveLength(1);
    expect(outcome.costUsd).toBeCloseTo(0.01 + 3 * 0.001, 10);
    expect(outcome.attempts[0]?.verifyCostUsd).toBeCloseTo(0.003, 10);
  });

  it('gives each verifier one requirement and nothing else', async () => {
    const { steward, payloads } = stewardWith(new ScriptedRunner(['Your refund confirmed for order #42.']), KEYWORDS);
    await steward.deliver(task());
    expect(payloads).toHaveLength(3);
    for (const payload of payloads) {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(['requirement', 'result', 'taskInput']);
      const mentioned = ['confirms the refund', 'order number', 'delivery date'].filter((text) => payload.includes(text));
      expect(mentioned).toHaveLength(1);
    }
  });

  it('runs again with the unmet checks in memory, and delivers once they are met', async () => {
    const runner = new ScriptedRunner(['Refund confirmed. It will arrive Friday.', 'Your refund confirmed for order #42.']);
    const { steward } = stewardWith(runner, KEYWORDS);
    const outcome = await steward.deliver(task());
    expect(outcome.status).toBe('delivered');
    expect(outcome.attempts.map((attempt) => attempt.verdicts.filter((verdict) => !verdict.met).map((verdict) => verdict.id))).toEqual([['c1', 'c2', 'non-goal-1'], []]);
    expect(runner.calls[0]?.memory).toBeUndefined();
    const note = runner.calls[1]?.memory?.[0] ?? '';
    expect(note).toContain('Must: Given any request, when the agent replies, then the reply states the order number');
    expect(note).toContain('Must not: Promise a delivery date');
    expect(note).toContain('missing #42');
  });

  it('reports exactly what is missing when the attempts run out', async () => {
    const runner = new ScriptedRunner(Array(3).fill('Your refund confirmed.'));
    const { steward } = stewardWith(runner, KEYWORDS);
    const outcome = await steward.deliver(task());
    expect(outcome.status).toBe('incomplete');
    expect(outcome.attempts).toHaveLength(STEWARD_MAX_ATTEMPTS);
    expect(outcome.missing.map((verdict) => verdict.id)).toEqual(['c2']);
    expect(outcome.missing[0]?.evidence).toBe('missing #42');
    expect(outcome.output).toBe('Your refund confirmed.');
  });

  it('stays within the budget: each run gets only what is left after verification is reserved', async () => {
    const runner = new ScriptedRunner(Array(3).fill('Your refund confirmed.'), 0.045);
    const { steward } = stewardWith(runner, KEYWORDS);
    const outcome = await steward.deliver(task());
    expect(runner.calls.map((call) => call.maxCostUsd)).toEqual([expect.closeTo(0.097, 10), expect.closeTo(0.049, 10), expect.closeTo(0.001, 10)]);
    expect(outcome).toMatchObject({ status: 'incomplete', reason: 'attempt 3 did not complete: run budget exceeded', output: 'Your refund confirmed.' });
    expect(outcome.missing.map((verdict) => verdict.id)).toEqual(['c2']);
    expect(outcome.costUsd).toBeLessThanOrEqual(SPEC.budget.maxCostUsdPerRun);

    // Verification holds back at most a quarter of a small budget, and the run itself is refused within the rest.
    const small = new ScriptedRunner(['x']);
    const tiny = await stewardWith(small, KEYWORDS).steward.deliver(task({ spec: { ...SPEC, budget: { maxCostUsdPerRun: 0.002 } } }));
    expect(small.calls.map((call) => call.maxCostUsd)).toEqual([expect.closeTo(0.0015, 10)]);
    expect(tiny).toMatchObject({ status: 'failed', reason: 'the run did not complete: run budget exceeded', costUsd: 0 });
  });

  it('fails without verifying when the run does not complete, and never delivers on a failed verification', async () => {
    const failing = stewardWith(new ScriptedRunner([{ fail: 'tool call denied by policy' }]), KEYWORDS);
    const failed = await failing.steward.deliver(task());
    expect(failed).toMatchObject({ status: 'failed', output: null, reason: 'the run did not complete: tool call denied by policy' });
    expect(failing.payloads).toHaveLength(0);

    const broken = stewardWith(new ScriptedRunner(Array(3).fill('Your refund confirmed for order #42.')), { ...KEYWORDS, 'delivery date': 'THROW' });
    const unverified = await broken.steward.deliver(task());
    expect(unverified.status).toBe('incomplete');
    expect(unverified.missing).toEqual([expect.objectContaining({ id: 'non-goal-1', met: false, evidence: 'could not be verified: judge timed out' })]);
  });

  it('reports each attempt\'s run and verification as they start, and each attempt as it ends, without stopping for a failing listener', async () => {
    const runner = new ScriptedRunner(['Your refund confirmed. It will arrive Friday.', { fail: 'tool call denied by policy' }]);
    const { steward } = stewardWith(runner, KEYWORDS);
    const events: StewardProgressEvent[] = [];
    const outcome = await steward.deliver(task({ onProgress: (event) => { events.push(event); throw new Error('listener broke'); } }));
    expect(outcome.status).toBe('incomplete');
    expect(events.map((event) => `${event.kind}:${event.kind === 'attempt-ended' ? event.summary.attempt : event.attempt}`))
      .toEqual(['attempt-started:1', 'verify-started:1', 'attempt-ended:1', 'attempt-started:2', 'attempt-ended:2']);
    expect(events[0]).toMatchObject({ executionId: runner.calls[0]?.executionId });
    expect(events[2]).toEqual({ kind: 'attempt-ended', summary: {
      attempt: 1, executionId: runner.calls[0]?.executionId, runStatus: 'completed', runCostUsd: 0.01, verifyCostUsd: expect.closeTo(0.003, 10), checks: 3, met: 1,
    } });
    // A run that did not complete is not verified.
    expect(events[4]).toMatchObject({ summary: { attempt: 2, runStatus: 'failed', verifyCostUsd: 0, checks: 0, met: 0 } });
  });

  it('refuses to deliver an outcome for an intent with nothing to verify', async () => {
    const runner = new ScriptedRunner(['anything']);
    const { steward } = stewardWith(runner, {});
    const outcome = await steward.deliver(task({ spec: { criteria: [], nonGoals: [], budget: { maxCostUsdPerRun: 1 } } }));
    expect(outcome.status).toBe('failed');
    expect(runner.calls).toHaveLength(0);
  });
});
