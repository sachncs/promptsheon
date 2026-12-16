import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { EvaluationAgent, type CaseResult } from '../src/agents/evaluation/evaluation.js';
import type { EvalRun, DatasetCase } from '@promptsheon/shared';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';

const liveConfig = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });
const JUDGE_MAX_TOKENS = 1024;
/** Too small for any complete verdict. */
const TRUNCATED_MAX_TOKENS = 4;

const ARITHMETIC = 'What is 2 + 2?';
const GEOGRAPHY = 'What is the capital of France?';

let replay: ClaudeReplay;
beforeEach(async () => {
  replay = await startClaude('evaluation-agent');
});
afterEach(async () => {
  await replay.close();
});

function makeCase(id: string, question: string, expected: string, seq = 0): DatasetCase {
  return {
    id,
    datasetId: 'd1',
    seq,
    inputs: JSON.stringify({ question }),
    expected: JSON.stringify(expected),
    description: '',
  };
}

/** An evaluation agent whose judges run on recorded Claude. */
function claudeAgent(): EvaluationAgent {
  return new EvaluationAgent(liveConfig, () => claudeModel(replay, JUDGE_MAX_TOKENS));
}

/** `getActual` that answers each question from `answers`. */
function answering(answers: Record<string, string>): (inputs: Record<string, unknown>) => Promise<string> {
  return async (inputs) => answers[String(inputs['question'])] ?? '';
}

const evalRun: EvalRun = {
  id: 'r1',
  releaseId: 'rel1',
  datasetId: 'd1',
  source: 'release',
  scorer: 'llm-judge',
  score: 0,
  passed: 0,
  failed: 0,
  total: 0,
  status: 'running',
  startedAt: '2026-01-01T00:00:00Z',
  finishedAt: null,
  startedBy: null,
  error: null,
};

describe('EvaluationAgent.runEval', () => {
  it('aggregates scores across cases (100% pass)', async () => {
    const result = await claudeAgent().runEval(
      evalRun,
      [makeCase('a', ARITHMETIC, '4'), makeCase('b', GEOGRAPHY, 'Paris', 1)],
      answering({ [ARITHMETIC]: '4', [GEOGRAPHY]: 'Paris' }),
    );
    expect(result).toMatchObject({ score: 1, passed: 2, failed: 0, status: 'passed' });
    expect(replay.requests).toHaveLength(2);
  });

  it('reports failed (0% pass)', async () => {
    const result = await claudeAgent().runEval(evalRun, [makeCase('a', ARITHMETIC, '4')], answering({ [ARITHMETIC]: '5' }));
    expect(result).toMatchObject({ score: 0, passed: 0, failed: 1, status: 'failed' });
  });

  it('handles empty case list (returns 0% score)', async () => {
    const result = await claudeAgent().runEval(evalRun, [], async () => 'ok');
    expect(result.score).toBe(0);
    expect(result.total).toBe(0);
    expect(replay.requests).toHaveLength(0);
  });

  it('computes mixed pass rate (1/2 pass = 50%)', async () => {
    const result = await claudeAgent().runEval(
      evalRun,
      [makeCase('a', ARITHMETIC, '4'), makeCase('b', GEOGRAPHY, 'Paris', 1)],
      answering({ [ARITHMETIC]: '4', [GEOGRAPHY]: 'Berlin' }),
    );
    expect(result).toMatchObject({ passed: 1, failed: 1, score: 0.5 });
  });

  it('isolates a judge failure to its case and finishes the run', async () => {
    const results: CaseResult[] = [];
    const cases = [makeCase('a', ARITHMETIC, '4'), makeCase('b', GEOGRAPHY, 'Paris', 1), makeCase('c', 'Summarise the attached file.', 'a summary', 2)];
    // The first judge call meets an overloaded API; the third judge is cut off
    // after a few tokens, so Claude's reply is unusable as a verdict.
    replay.injectFault({ status: 529 });
    let judges = 0;
    const agent = new EvaluationAgent(liveConfig, () => claudeModel(replay, ++judges === 3 ? TRUNCATED_MAX_TOKENS : JUDGE_MAX_TOKENS));
    const result = await agent.runEval(evalRun, cases, answering({
      [ARITHMETIC]: '4',
      [GEOGRAPHY]: 'Paris',
      'Summarise the attached file.': 'The file describes quarterly revenue.',
    }), undefined, undefined, (r) => results.push(r));

    expect(results.map((r) => r.outcome)).toEqual(['error', 'pass', 'error']);
    expect(results[0]?.error).toMatch(/overloaded|529/i);
    expect(results[0]?.passed).toBe(false);
    expect(results[2]?.error).toContain('evaluation error');
    expect(result).toMatchObject({ passed: 1, failed: 2, total: 3, status: 'failed' });
  });

  it('isolates a failing getActual to its case', async () => {
    const results: CaseResult[] = [];
    let calls = 0;
    const getActual = async (): Promise<string> => {
      calls += 1;
      if (calls === 1) throw new Error('endpoint down');
      return '4';
    };
    await claudeAgent().runEval(evalRun, [makeCase('a', ARITHMETIC, '4'), makeCase('b', ARITHMETIC, '4', 1)], getActual, undefined, undefined, (r) => results.push(r));
    expect(results.map((r) => r.outcome)).toEqual(['error', 'pass']);
    expect(replay.requests).toHaveLength(1);
  });

  it('reports malformed stored case inputs as an error outcome without calling the judge', async () => {
    const results: CaseResult[] = [];
    const invalid = { ...makeCase('a', ARITHMETIC, '4'), inputs: 'not-json' };
    await claudeAgent().runEval(evalRun, [invalid], async () => 'ok', undefined, undefined, (r) => results.push(r));
    expect(results[0]).toMatchObject({ outcome: 'error' });
    expect(results[0]?.error).toContain('inputs are not valid JSON');
    expect(replay.requests).toHaveLength(0);
  });

  it('passes a plain-text answer on the deterministic scorer, whether its expected value is a JSON string or bare text', async () => {
    const results: CaseResult[] = [];
    const bare = { ...makeCase('b', GEOGRAPHY, 'Paris', 1), expected: 'Paris' };
    const result = await claudeAgent().runEval(
      { ...evalRun, scorer: 'deterministic' },
      [makeCase('a', GEOGRAPHY, 'Paris'), bare],
      answering({ [GEOGRAPHY]: 'Paris' }),
      undefined, undefined, (r) => results.push(r),
    );
    expect(results.map((r) => r.outcome)).toEqual(['pass', 'pass']);
    expect(result).toMatchObject({ passed: 2, failed: 0, status: 'passed' });
    expect(replay.requests).toHaveLength(0);
  });

  it('forwards the tool-call trajectory to the judge', async () => {
    await claudeAgent().runEval(
      { ...evalRun, scorer: 'trajectory' },
      [makeCase('a', 'Refund order 9.', 'order 9 refunded')],
      async () => ({ output: 'Order 9 has been refunded.', toolCalls: [{ tool: 'refund_order', args: { id: 9 } }], transcript: 'user: refund' }),
    );
    const sent = JSON.stringify(replay.requests[0]?.body.messages);
    expect(sent).toContain('refund_order');
    expect(sent).toContain('user: refund');
  });

  it('uses the multi-scorer path when the manifest lists several scorers', async () => {
    const manifest = buildLeafManifest({ evaluation: { datasets: [], scorers: ['helpfulness', 'coherence'], passThreshold: 0.5 } });
    const results: CaseResult[] = [];
    await claudeAgent().runEval(
      evalRun,
      [makeCase('a', ARITHMETIC, '4')],
      answering({ [ARITHMETIC]: 'Bananas purple, the seventh of never; arithmetic declines.' }),
      undefined,
      manifest,
      (r) => results.push(r),
    );
    expect(results[0]).toMatchObject({ outcome: 'fail', passed: false });
    // One judge call per listed scorer, each under its own instruction.
    expect(replay.requests).toHaveLength(2);
    expect(JSON.stringify(replay.requests[0]?.body.system)).not.toBe(JSON.stringify(replay.requests[1]?.body.system));
  });
});
