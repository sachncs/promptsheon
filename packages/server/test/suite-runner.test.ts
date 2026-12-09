import { describe, it, expect } from 'vitest';
import { EvalSuiteRunner } from '../src/agents/evaluation/suite-runner.js';
import { EvaluatorRegistry } from '../src/agents/evaluation/registry.js';
import { ScriptedModel, errorTurn, textTurn } from './helpers/scripted-model.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';

const liveConfig = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });
const manifestWith = (scorers: string[]) =>
  buildLeafManifest({ evaluation: { datasets: [], scorers, passThreshold: 0.5 } });

const verdict = (score: number) =>
  textTurn(JSON.stringify({ score, passed: score >= 0.5, reasoning: `score ${score}` }));

function runnerWith(model: ScriptedModel): EvalSuiteRunner {
  return new EvalSuiteRunner(liveConfig, new EvaluatorRegistry(liveConfig, () => model));
}

describe('EvalSuiteRunner', () => {
  it('returns a failing zero result when no scorers are declared', async () => {
    const result = await new EvalSuiteRunner(buildTestConfig()).run(manifestWith([]), { actual: 'x' });
    expect(result).toEqual({ scorerResults: [], aggregateScore: 0, passed: false, errored: false });
  });

  it('records an unknown scorer as an errored failure instead of dropping it', async () => {
    const model = new ScriptedModel([verdict(1)]);
    const result = await runnerWith(model).run(manifestWith(['helpfulness', 'not-a-real-scorer']), { actual: 'x' });
    expect(result.scorerResults).toHaveLength(2);
    expect(result.scorerResults[1]).toMatchObject({ evaluatorName: 'not-a-real-scorer', passed: false, errored: true });
    expect(result.passed).toBe(false);
    expect(result.errored).toBe(true);
  });

  it('isolates a throwing scorer and still runs the remaining ones', async () => {
    const model = new ScriptedModel([errorTurn(new Error('429')), verdict(0.9)]);
    const result = await runnerWith(model).run(manifestWith(['helpfulness', 'coherence']), { actual: 'x' });
    expect(result.scorerResults[0]).toMatchObject({ errored: true, passed: false });
    expect(result.scorerResults[0]?.reasoning).toContain('429');
    expect(result.scorerResults[1]).toMatchObject({ passed: true, score: 0.9 });
    expect(result.passed).toBe(false);
  });

  it('honours the scorers override and passes the trajectory to each scorer', async () => {
    const model = new ScriptedModel([verdict(1)]);
    const result = await runnerWith(model).run(
      manifestWith(['helpfulness']),
      { actual: 'x', toolCalls: [{ tool: 'lookup', args: { id: 1 } }], transcript: 'user: hi' },
      { scorers: ['trajectory'] },
    );
    expect(result.scorerResults.map((r) => r.evaluatorName)).toEqual(['trajectory']);
    expect(JSON.stringify(model.calls[0]?.messages)).toContain('lookup');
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
