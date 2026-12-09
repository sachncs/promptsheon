import { describe, it, expect } from 'vitest';
import { EvaluationAgent, type CaseResult } from '../src/agents/evaluation/evaluation.js';
import type { EvalRun, DatasetCase } from '@promptsheon/shared';
import { ScriptedModel, errorTurn, textTurn, type ScriptedTurn } from './helpers/scripted-model.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';

const liveConfig = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });

const PASS = textTurn('{"score": 1, "passed": true, "reasoning": "lgtm"}');
const FAIL = textTurn('{"score": 0, "passed": false, "reasoning": "no"}');

function makeCase(id: string, inputs: unknown, expected: unknown, seq = 0): DatasetCase {
  return {
    id,
    datasetId: 'd1',
    seq,
    inputs: JSON.stringify(inputs),
    expected: JSON.stringify(expected),
    description: '',
  };
}

function agentWith(turns: ScriptedTurn[]): { agent: EvaluationAgent; model: ScriptedModel } {
  const model = new ScriptedModel(turns);
  return { agent: new EvaluationAgent(liveConfig, () => model), model };
}

const evalRun: EvalRun = {
  id: 'r1',
  releaseId: 'rel1',
  datasetId: 'd1',
  scorer: 'llm-judge',
  score: 0,
  passed: 0,
  failed: 0,
  total: 0,
  status: 'running',
  startedAt: '2026-01-01T00:00:00Z',
  finishedAt: null,
};

describe('EvaluationAgent.runEval', () => {
  it('aggregates scores across cases (100% pass)', async () => {
    const { agent } = agentWith([PASS, PASS]);
    const result = await agent.runEval(evalRun, [makeCase('a', { a: 1 }, { b: 2 }), makeCase('b', { a: 3 }, { b: 4 })], async () => 'ok');
    expect(result).toMatchObject({ score: 1, passed: 2, failed: 0, status: 'passed' });
  });

  it('reports failed (0% pass)', async () => {
    const { agent } = agentWith([FAIL]);
    const result = await agent.runEval(evalRun, [makeCase('a', { a: 1 }, { b: 2 })], async () => 'ok');
    expect(result).toMatchObject({ score: 0, passed: 0, failed: 1, status: 'failed' });
  });

  it('handles empty case list (returns 0% score)', async () => {
    const { agent } = agentWith([]);
    const result = await agent.runEval(evalRun, [], async () => 'ok');
    expect(result.score).toBe(0);
    expect(result.total).toBe(0);
  });

  it('computes mixed pass rate (1/2 pass = 50%)', async () => {
    const { agent } = agentWith([PASS, FAIL]);
    const result = await agent.runEval(evalRun, [makeCase('a', {}, {}), makeCase('b', {}, {}, 1)], async () => 'ok');
    expect(result).toMatchObject({ passed: 1, failed: 1, score: 0.5 });
  });

  it('isolates a judge failure to its case and finishes the run', async () => {
    const { agent } = agentWith([errorTurn(new Error('overloaded')), PASS, textTurn('I cannot grade this.')]);
    const results: CaseResult[] = [];
    const cases = [makeCase('a', {}, {}), makeCase('b', {}, {}, 1), makeCase('c', {}, {}, 2)];
    const result = await agent.runEval(evalRun, cases, async () => 'ok', undefined, undefined, (r) => results.push(r));

    expect(results.map((r) => r.outcome)).toEqual(['error', 'pass', 'error']);
    expect(results[0]?.error).toContain('overloaded');
    expect(results[0]?.passed).toBe(false);
    expect(result).toMatchObject({ passed: 1, failed: 2, total: 3, status: 'failed' });
  });

  it('isolates a failing getActual to its case', async () => {
    const { agent } = agentWith([PASS]);
    const results: CaseResult[] = [];
    let calls = 0;
    const getActual = async (): Promise<string> => {
      calls += 1;
      if (calls === 1) throw new Error('endpoint down');
      return 'ok';
    };
    await agent.runEval(evalRun, [makeCase('a', {}, {}), makeCase('b', {}, {}, 1)], getActual, undefined, undefined, (r) => results.push(r));
    expect(results.map((r) => r.outcome)).toEqual(['error', 'pass']);
  });

  it('reports malformed stored case inputs as an error outcome without calling the judge', async () => {
    const { agent, model } = agentWith([]);
    const results: CaseResult[] = [];
    const invalid = { ...makeCase('a', {}, {}), inputs: 'not-json' };
    await agent.runEval(evalRun, [invalid], async () => 'ok', undefined, undefined, (r) => results.push(r));
    expect(results[0]).toMatchObject({ outcome: 'error' });
    expect(results[0]?.error).toContain('inputs are not valid JSON');
    expect(model.calls).toHaveLength(0);
  });

  it('forwards the tool-call trajectory to the judge', async () => {
    const { agent, model } = agentWith([PASS]);
    await agent.runEval(
      { ...evalRun, scorer: 'trajectory' },
      [makeCase('a', {}, {})],
      async () => ({ output: 'done', toolCalls: [{ tool: 'refund_order', args: { id: 9 } }], transcript: 'user: refund' }),
    );
    const sent = JSON.stringify(model.calls[0]?.messages);
    expect(sent).toContain('refund_order');
    expect(sent).toContain('user: refund');
  });

  it('uses the multi-scorer path when the manifest lists several scorers', async () => {
    const { agent } = agentWith([PASS, FAIL]);
    const manifest = buildLeafManifest({ evaluation: { datasets: [], scorers: ['helpfulness', 'coherence'], passThreshold: 0.5 } });
    const results: CaseResult[] = [];
    await agent.runEval(evalRun, [makeCase('a', {}, {})], async () => 'ok', undefined, manifest, (r) => results.push(r));
    expect(results[0]).toMatchObject({ outcome: 'fail', passed: false });
  });
});
