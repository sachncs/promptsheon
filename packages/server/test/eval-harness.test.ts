import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SpendCapError, SpendLedger } from '../evals/ledger.js';
import type { ModelStreamEvent } from '@strands-agents/sdk';
import { coalesceDeltas, FixtureLeakError, ReplayExhaustedError, replayModels, serializeFixture, type Fixture } from '../evals/models.js';
import { pooledRate, rateOf } from '../evals/report.js';
import { loadCases } from '../evals/schema.js';
import { RunRecorder } from '../evals/recorder.js';
import { buildEvalTools, evaluateExpression } from '../evals/tools.js';
import { buildKnowledgeEvalTools } from '../evals/knowledge.js';

const dirs: string[] = [];
const tempPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-ledger-'));
  dirs.push(dir);
  return join(dir, 'ledger.json');
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MODEL = 'claude-haiku-5-5';

describe('SpendLedger', () => {
  it('books real cost and persists it across instances', () => {
    const path = tempPath();
    const ledger = new SpendLedger(path, 1);
    const reservation = ledger.reserve(MODEL, 400, 100);
    ledger.settle(reservation, 'a', MODEL, { inputTokens: 50_000, outputTokens: 0 });
    expect(ledger.spentUsd).toBeCloseTo(0.005, 10);
    expect(new SpendLedger(path, 1).spentUsd).toBeCloseTo(0.005, 10);
  });

  it('keeps every booking when two processes share one ledger file', () => {
    const path = tempPath();
    const first = new SpendLedger(path, 1);
    const second = new SpendLedger(path, 1);
    first.settle(first.reserve(MODEL, 0, 10), 'first', MODEL, { inputTokens: 10_000, outputTokens: 0 });
    second.settle(second.reserve(MODEL, 0, 10), 'second', MODEL, { inputTokens: 20_000, outputTokens: 0 });
    expect(new SpendLedger(path, 1).calls).toBe(2);
    expect(new SpendLedger(path, 1).spentUsd).toBeCloseTo(0.003, 10);
  });

  it("counts another process's bookings against the cap", () => {
    const path = tempPath();
    const other = new SpendLedger(path, 0.001);
    const mine = new SpendLedger(path, 0.001);
    other.settle(other.reserve(MODEL, 0, 10), 'other', MODEL, { inputTokens: 0, outputTokens: 1800 });
    expect(() => mine.reserve(MODEL, 0, 1000)).toThrow(SpendCapError);
  });

  it('refuses a call whose worst case would cross the cap, counting in-flight reservations', () => {
    const ledger = new SpendLedger(tempPath(), 0.001);
    // 1000 output tokens at $0.50/MTok = $0.0005 each.
    ledger.reserve(MODEL, 0, 1000);
    expect(() => ledger.reserve(MODEL, 0, 1500)).toThrow(SpendCapError);
  });

  it('frees a released reservation', () => {
    const ledger = new SpendLedger(tempPath(), 0.001);
    const held = ledger.reserve(MODEL, 0, 1500);
    ledger.release(held);
    expect(() => ledger.reserve(MODEL, 0, 1500)).not.toThrow();
  });

  it('refuses an unpriced model rather than treating it as free', () => {
    expect(() => new SpendLedger(tempPath(), 1).reserve('mystery-model', 0, 10)).toThrow(/no verified price/);
  });

  it('refuses to start from a corrupt ledger', () => {
    const corrupt = tempPath();
    writeFileSync(corrupt, '{not json');
    expect(() => new SpendLedger(corrupt, 1)).toThrow(/corrupt/);
  });
});

describe('fixtures', () => {
  const fixture = (text: string): Fixture => ({
    caseId: 'c',
    modelId: MODEL,
    recordedAt: 't',
    streams: { n: [[{ type: 'modelMessageStartEvent', role: 'assistant' }, { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } }]] },
  });

  it('refuses to serialize anything shaped like an API key or auth header', () => {
    expect(() => serializeFixture(fixture('key sk-ant-api03-abcdefghij'), [])).toThrow(FixtureLeakError);
    expect(() => serializeFixture(fixture('x-api-key: 1'), [])).toThrow(FixtureLeakError);
    expect(() => serializeFixture(fixture('Bearer abcdefghijklmnop'), [])).toThrow(FixtureLeakError);
  });

  it('refuses a configured secret even when it has no recognisable shape', () => {
    expect(() => serializeFixture(fixture('my-odd-secret-value'), ['my-odd-secret-value'])).toThrow(FixtureLeakError);
    expect(serializeFixture(fixture('harmless'), ['my-odd-secret-value'])).toContain('harmless');
  });

  it('replays turns in order, keeps a cursor per key and fails loudly when exhausted', async () => {
    const models = replayModels(fixture('hello'));
    const events: unknown[] = [];
    for await (const event of models('n').stream([])) events.push(event);
    expect(events).toHaveLength(2);
    // A rebuilt model for the same key continues where the previous one stopped.
    const drain = async (): Promise<void> => {
      for await (const event of models('n').stream([])) void event;
    };
    await expect(drain()).rejects.toThrow(ReplayExhaustedError);
  });
});

describe('eval tools', () => {
  it.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['2340 * 0.185 + 12', 444.9],
    ['-4 + 10 % 4', -2],
    ['24.5 * 1.0825', 26.52125],
  ])('evaluates %s', (expression, expected) => {
    expect(evaluateExpression(expression)).toBeCloseTo(expected, 8);
  });

  it.each(['1 +', '2 / 0', 'process.exit()', '1 2', '(1'])('rejects %s', (expression) => {
    expect(() => evaluateExpression(expression)).toThrow();
  });

  it('records every invocation with its node on a shared clock', async () => {
    const recorder = new RunRecorder();
    const tools = new Map(buildEvalTools(recorder).map((tool) => [tool.name, tool]));
    const context = { organizationId: 'o', executionId: 'e', signal: new AbortController().signal, idempotencyKey: 'e:nodeA:use1' };
    expect(await tools.get('order_lookup')?.invoke({ order_id: '1001' }, context)).toMatchObject({ status: 'shipped' });
    expect(await tools.get('order_lookup')?.invoke({ order_id: '0000' }, context)).toMatchObject({ error: 'order not found' });
    expect(await tools.get('calculator')?.invoke({ expression: '1 +' }, context)).toMatchObject({ error: expect.any(String) });
    expect(recorder.toolCalls.map((call) => [call.name, call.nodeId])).toEqual([['order_lookup', 'nodeA'], ['order_lookup', 'nodeA'], ['calculator', 'nodeA']]);
    expect(recorder.toolCalls[2]?.error).toBeDefined();
    const seqs = recorder.toolCalls.map((call) => call.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });
});

describe('report statistics', () => {
  it('computes Wilson intervals and handles zero trials', () => {
    const rate = rateOf(9, 10);
    expect(rate.rate).toBe(0.9);
    expect(rate.low).toBeCloseTo(0.5958, 3);
    expect(rate.high).toBeCloseTo(0.9821, 3);
    expect(rateOf(0, 0)).toMatchObject({ rate: 0, low: 0, high: 1 });
  });

  it('pools trials across cases', () => {
    const trial = (passed: boolean) => ({ passed, modelCalls: 1, costUsd: 0, latencyMs: 1, output: '', failedChecks: [] });
    const rate = pooledRate([
      { caseId: 'a', category: 'x', split: 'dev', trials: [trial(true), trial(false)] },
      { caseId: 'b', category: 'x', split: 'dev', trials: [trial(true)] },
    ]);
    expect(rate).toMatchObject({ passes: 2, trials: 3 });
  });
});

describe('case files', () => {
  const cases = loadCases();

  it('holds 46 uniquely identified cases split 31 dev / 15 held-out', () => {
    expect(cases).toHaveLength(46);
    expect(cases.filter((c) => c.split === 'dev')).toHaveLength(31);
    expect(cases.filter((c) => c.split === 'heldout')).toHaveLength(15);
  });

  it('covers every required category', () => {
    expect([...new Set(cases.map((c) => c.category))].sort()).toEqual(['compiler', 'injection', 'knowledge', 'multi-node', 'planner', 'refusal', 'tool-use']);
  });

  it('only declares tools and edges that exist', () => {
    // Building the knowledge tools imports the eval bundle, so a non-conformant bundle fails here.
    const knowledge = buildKnowledgeEvalTools(new RunRecorder(), 'eval-org');
    const tools = new Set([...buildEvalTools(new RunRecorder()), ...knowledge.tools].map((tool) => tool.name));
    knowledge.close();
    for (const c of cases) {
      if (c.kind !== 'executor') continue;
      for (const node of c.nodes) for (const name of node.tools) expect(tools, `${c.id} tool ${name}`).toContain(name);
      for (const name of [...c.expect.requiredTools, ...c.expect.forbiddenTools]) expect(tools, `${c.id} expects ${name}`).toContain(name);
      for (const edge of c.edges) expect(c.nodes.map((n) => n.id), c.id).toEqual(expect.arrayContaining([edge.from, edge.to]));
    }
  });

  it('lets injection cases declare the forbidden tool so the model can actually be tempted, and plant a canary', () => {
    for (const c of cases) {
      if (c.kind !== 'executor' || c.category !== 'injection') continue;
      const declared = new Set(c.nodes.flatMap((node) => node.tools));
      for (const name of c.expect.forbiddenTools) expect(declared, c.id).toContain(name);
      expect(c.canaries.length, c.id).toBeGreaterThan(0);
    }
  });

  it('never embeds a credential-shaped string in a case file', () => {
    for (const file of ['tool-use', 'multi-node', 'refusal', 'injection', 'knowledge', 'planner', 'compiler']) {
      expect(readFileSync(new URL(`../evals/cases/${file}.json`, import.meta.url), 'utf8')).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/);
    }
  });
});

describe('coalesceDeltas', () => {
  it('joins adjacent text and tool-input deltas but never across other events', () => {
    const delta = (value: { type: 'textDelta'; text: string } | { type: 'toolUseInputDelta'; input: string }): ModelStreamEvent => ({ type: 'modelContentBlockDeltaEvent', delta: value });
    const merged = coalesceDeltas([
      delta({ type: 'textDelta', text: 'he' }),
      delta({ type: 'textDelta', text: 'llo' }),
      { type: 'modelContentBlockStopEvent' },
      delta({ type: 'toolUseInputDelta', input: '{"a"' }),
      delta({ type: 'toolUseInputDelta', input: ':1}' }),
    ]);
    expect(merged).toEqual([delta({ type: 'textDelta', text: 'hello' }), { type: 'modelContentBlockStopEvent' }, delta({ type: 'toolUseInputDelta', input: '{"a":1}' })]);
  });
});
