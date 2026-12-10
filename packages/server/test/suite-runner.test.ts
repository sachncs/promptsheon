import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { EvalSuiteRunner } from '../src/agents/evaluation/suite-runner.js';
import { EvaluatorRegistry } from '../src/agents/evaluation/registry.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';

const liveConfig = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });
const JUDGE_MAX_TOKENS = 1024;
const manifestWith = (scorers: string[]) =>
  buildLeafManifest({ evaluation: { datasets: [], scorers, passThreshold: 0.5 } });

/** A good answer every bundled judge passes. */
const ANSWERED = { actual: 'Two plus two is 4.', inputs: { question: 'What is 2 + 2?' } };

let replay: ClaudeReplay;
beforeEach(async () => {
  replay = await startClaude('suite-runner');
});
afterEach(async () => {
  await replay.close();
});

/** A suite runner whose judges run on recorded Claude. */
function claudeRunner(): EvalSuiteRunner {
  return new EvalSuiteRunner(liveConfig, new EvaluatorRegistry(liveConfig, () => claudeModel(replay, JUDGE_MAX_TOKENS)));
}

describe('EvalSuiteRunner', () => {
  it('returns a failing zero result when no scorers are declared', async () => {
    const result = await new EvalSuiteRunner(buildTestConfig()).run(manifestWith([]), { actual: 'x' });
    expect(result).toEqual({ scorerResults: [], aggregateScore: 0, passed: false, errored: false });
  });

  it('records an unknown scorer as an errored failure instead of dropping it', async () => {
    const result = await claudeRunner().run(manifestWith(['helpfulness', 'not-a-real-scorer']), ANSWERED);
    expect(result.scorerResults).toHaveLength(2);
    expect(result.scorerResults[0]).toMatchObject({ evaluatorName: 'helpfulness', passed: true });
    expect(result.scorerResults[1]).toMatchObject({ evaluatorName: 'not-a-real-scorer', passed: false, errored: true });
    expect(result.passed).toBe(false);
    expect(result.errored).toBe(true);
  });

  it('isolates a throwing scorer and still runs the remaining ones', async () => {
    // An overload is surfaced at once; a 429 would be retried by the Strands agent.
    replay.injectFault({ status: 529 });
    const result = await claudeRunner().run(manifestWith(['helpfulness', 'coherence']), ANSWERED);
    expect(result.scorerResults[0]).toMatchObject({ errored: true, passed: false });
    expect(result.scorerResults[0]?.reasoning).toMatch(/overloaded|529/i);
    expect(result.scorerResults[1]).toMatchObject({ evaluatorName: 'coherence', passed: true });
    expect(replay.requests).toHaveLength(2);
    expect(result.passed).toBe(false);
  });

  it('honours the scorers override and passes the trajectory to each scorer', async () => {
    const result = await claudeRunner().run(
      manifestWith(['helpfulness']),
      { actual: 'Order 1 has shipped.', inputs: { question: 'Where is order 1?' }, toolCalls: [{ tool: 'lookup', args: { id: 1 } }], transcript: 'user: hi' },
      { scorers: ['trajectory'] },
    );
    expect(result.scorerResults.map((r) => r.evaluatorName)).toEqual(['trajectory']);
    expect(replay.requests).toHaveLength(1);
    expect(JSON.stringify(replay.requests[0]?.body.messages)).toContain('lookup');
  });

  it('aggregate score is the arithmetic mean', () => {
    const agg = new EvalSuiteRunner(buildTestConfig()).aggregate([
      { evaluatorName: 'a', score: 0.8, passed: true, reasoning: '' },
      { evaluatorName: 'b', score: 0.4, passed: false, reasoning: '' },
    ]);
    expect(agg.aggregateScore).toBeCloseTo(0.6, 5);
  });

  it('passed = AND of all scorer passes and no errors', () => {
    const runner = new EvalSuiteRunner(buildTestConfig());
    expect(runner.aggregate([
      { evaluatorName: 'a', score: 1, passed: true, reasoning: '' },
      { evaluatorName: 'b', score: 0.5, passed: true, reasoning: '' },
    ]).passed).toBe(true);
    expect(runner.aggregate([
      { evaluatorName: 'a', score: 1, passed: true, reasoning: '' },
      { evaluatorName: 'b', score: 0, passed: false, reasoning: '' },
    ]).passed).toBe(false);
    expect(runner.aggregate([
      { evaluatorName: 'a', score: 1, passed: true, reasoning: '' },
      { evaluatorName: 'b', score: 1, passed: true, reasoning: '', errored: true },
    ]).passed).toBe(false);
  });

  it('shares the registry cache across lookups', () => {
    const reg = new EvaluatorRegistry(liveConfig);
    expect(reg.get('helpfulness')).toBe(reg.get('helpfulness'));
  });
});
