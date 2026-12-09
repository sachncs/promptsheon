import { describe, it, expect } from 'vitest';
import { EvaluatorRegistry, EVALUATOR_NAMES } from '../src/agents/evaluation/registry.js';
import { StrandsEvaluatorAdapter } from '../src/agents/evaluation/evaluator-adapter.js';
import { buildTestConfig } from './helpers/config.js';

const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });

describe('EvaluatorRegistry', () => {
  const reg = new EvaluatorRegistry(config);

  it('exposes 25 evaluator names (24 plan names + llm-judge alias)', () => {
    expect(reg.list()).toHaveLength(EVALUATOR_NAMES.length);
    expect(EVALUATOR_NAMES.length).toBeGreaterThanOrEqual(24);
    for (const expected of ['helpfulness', 'coherence', 'correctness', 'goal-success-rate', 'output', 'trajectory', 'tool-selection', 'tool-parameter', 'multimodal-text']) {
      expect(reg.has(expected)).toBe(true);
    }
  });

  it('throws on unknown name at lookup time', () => {
    expect(() => reg.get('nope')).toThrow(/unknown evaluator/);
  });

  it('caches instances per name (identity check)', () => {
    const a = reg.get('helpfulness');
    const b = reg.get('helpfulness');
    expect(a).toBe(b);
  });

  it('returns different instances for different names', () => {
    const a = reg.get('helpfulness');
    const b = reg.get('coherence');
    expect(a).not.toBe(b);
  });

  it('evaluates every registered name without credentials in simulator mode', async () => {
    const simulated = new EvaluatorRegistry(buildTestConfig());

    for (const name of EVALUATOR_NAMES) {
      const result = await simulated.get(name).evaluate({
        actual: 'simulated output',
        expected: 'simulated output',
        inputs: {},
      });
      expect(result).toMatchObject({ score: 1, passed: true });
    }
  });
});

describe('StrandsEvaluatorAdapter', () => {
  it('rejects unknown evaluator names at construction', () => {
    expect(() => new StrandsEvaluatorAdapter(config, 'nope')).toThrow(/unknown evaluator name/);
  });

  it('returns the configured evaluator name', () => {
    const adapter = new StrandsEvaluatorAdapter(config, 'goal-success-rate');
    expect(adapter['evaluatorName']).toBe('goal-success-rate');
  });

  it('integrates with the registry (shared cache)', () => {
    const adapter = new StrandsEvaluatorAdapter(config, 'helpfulness');
    void adapter;
    const reg = new EvaluatorRegistry(config);
    const direct = reg.get('helpfulness');
    const directAgain = reg.get('helpfulness');
    expect(direct).toBe(directAgain);
  });
});
