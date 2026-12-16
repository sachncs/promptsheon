import { describe, it, expect } from 'vitest';
import { buildEvaluatorRegistry, getEvaluator } from '../src/evaluation/evaluators.js';
import { LLMScorer } from '../src/agents/evaluation/scorers.js';
import type { AppConfig } from '@promptsheon/shared';
import { createModel, UnsupportedProviderError } from '../src/agents/model.js';
import { CostCapExceededError } from '../src/hardening/cost-caps.js';
import { unbilledModelFactory } from '../src/agents/spend-gated-model.js';
import { buildTestConfig } from './helpers/config.js';
import { CLAUDE_MODEL_ID } from './helpers/claude.js';

/** Judge output budget: room for adaptive thinking plus a one-line verdict. */
const JUDGE_MAX_TOKENS = 2048;

/** The production model for the configured provider, answered from recorded exchanges. */
function judgeModel(config: AppConfig) {
  return () => createModel(config, { provider: 'anthropic', modelId: CLAUDE_MODEL_ID, maxTokens: JUDGE_MAX_TOKENS });
}

const buildConfig = (): AppConfig => buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });

describe('buildEvaluatorRegistry', () => {
  it('builds registry with 6 evaluators', () => {
    const reg = buildEvaluatorRegistry(buildConfig(), unbilledModelFactory(buildConfig()));
    expect(reg.size).toBe(6);
  });

  it('evaluators include the model-free deterministic scorer', () => {
    const reg = buildEvaluatorRegistry(buildConfig(), unbilledModelFactory(buildConfig()));
    expect([...reg.keys()].sort()).toEqual([
      'coherence', 'correctness', 'deterministic', 'goal-success-rate', 'helpfulness', 'llm-judge',
    ]);
  });

  it('getEvaluator returns the right instance', () => {
    const reg = buildEvaluatorRegistry(buildConfig(), unbilledModelFactory(buildConfig()));
    expect(getEvaluator(reg, 'helpfulness').name).toBe('helpfulness');
  });

  it('getEvaluator throws for unknown name', () => {
    const reg = buildEvaluatorRegistry(buildConfig(), unbilledModelFactory(buildConfig()));
    expect(() => getEvaluator(reg, 'unknown')).toThrow(/unknown evaluator/);
  });

  it('scores provider-backed names with Claude', async () => {
    const config = buildConfig();
    const reg = buildEvaluatorRegistry(config, judgeModel(config));

    for (const name of ['llm-judge', 'helpfulness', 'coherence', 'correctness', 'goal-success-rate']) {
      const result = await reg.get(name)?.evaluate({
        actual: 'Water boils at 100 degrees Celsius at sea level.',
        expected: 'Water boils at 100 degrees Celsius at sea level.',
        inputs: { question: 'At what temperature does water boil at sea level?' },
      });
      expect(result, name).toMatchObject({ passed: true });
      expect(result?.score, name).toBeGreaterThanOrEqual(0.5);
    }
  });

  it('runs the legacy scorer on Claude, and refuses billable calls without a metered model', async () => {
    const config = buildConfig();
    const input = { actual: '{"answer":"ok"}', expected: '{"answer":"ok"}', inputs: {} };

    await expect(new LLMScorer(config, judgeModel(config)).score(input)).resolves.toMatchObject({ passed: true });
    // Strands wraps the gate's refusal in its ModelError; the cause is the refusal itself.
    await expect(new LLMScorer(config).score(input)).rejects.toMatchObject({ cause: expect.any(CostCapExceededError) });
  });

  it('refuses the retired simulated provider', async () => {
    const config = buildTestConfig({ defaultProvider: 'simulated', defaultModel: 'promptsheon-simulator' });
    const reg = buildEvaluatorRegistry(config, () => createModel(config));

    await expect(reg.get('helpfulness')?.evaluate({ actual: 'a', expected: 'a', inputs: {} })).rejects.toThrow(UnsupportedProviderError);
  });
});

describe('deterministic evaluator', () => {
  const deterministic = () => getEvaluator(buildEvaluatorRegistry(buildConfig(), unbilledModelFactory(buildConfig())), 'deterministic');
  const verdict = async (actual: string, expected: string) => (await deterministic().evaluate({ actual, expected, inputs: {} })).passed;

  it('matches a plain-text answer against the JSON string it is expected to equal', async () => {
    expect(await verdict('Paris', '"Paris"')).toBe(true);
    expect(await verdict('  Paris\n', '"Paris"')).toBe(true);
    expect(await verdict('Lyon', '"Paris"')).toBe(false);
  });

  it('matches a plain-text answer against a plain-text expected value', async () => {
    expect(await verdict('Paris', 'Paris')).toBe(true);
    expect(await verdict('Paris', 'Lyon')).toBe(false);
  });

  it('still compares structured answers as JSON, whatever their whitespace', async () => {
    expect(await verdict('{ "city": "Paris", "rank": [1, 2] }', '{"city":"Paris","rank":[1,2]}')).toBe(true);
    expect(await verdict('{"city":"Lyon"}', '{"city":"Paris"}')).toBe(false);
    expect(await verdict('Paris', '{"output":"Paris"}')).toBe(false);
    expect(await verdict('4', '4')).toBe(true);
  });
});
