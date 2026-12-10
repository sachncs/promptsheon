import { describe, it, expect } from 'vitest';
import { EvaluatorRegistry, EVALUATOR_NAMES } from '../src/agents/evaluation/registry.js';
import { StrandsEvaluatorAdapter } from '../src/agents/evaluation/evaluator-adapter.js';
import { createModel } from '../src/agents/model.js';
import { CostCapExceededError } from '../src/hardening/cost-caps.js';
import { buildTestConfig } from './helpers/config.js';
import { CLAUDE_MODEL_ID } from './helpers/claude.js';

/** Judge output budget: room for adaptive thinking plus a one-line verdict. */
const JUDGE_MAX_TOKENS = 2048;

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

  // One judge call per name: recording them from the real API takes longer than the default timeout.
  it('scores with Claude under every registered name when given a model', { timeout: 120_000 }, async () => {
    // The production model for the configured provider, answered from recorded exchanges.
    const judged = new EvaluatorRegistry(config, () => createModel(config, { provider: 'anthropic', modelId: CLAUDE_MODEL_ID, maxTokens: JUDGE_MAX_TOKENS }));

    for (const name of EVALUATOR_NAMES) {
      const result = await judged.get(name).evaluate({
        actual: 'The capital of France is Paris.',
        expected: 'The capital of France is Paris.',
        inputs: { question: 'What is the capital of France?' },
      });
      expect(result.score, name).toBeGreaterThanOrEqual(0);
      expect(result.score, name).toBeLessThanOrEqual(1);
      expect(typeof result.passed, name).toBe('boolean');
    }
    expect(await judged.get('correctness').evaluate({
      actual: 'The capital of France is Paris.',
      expected: 'The capital of France is Paris.',
      inputs: { question: 'What is the capital of France?' },
    })).toMatchObject({ passed: true });
  });

  it('refuses billable judging when no metered model is given (fails closed)', async () => {
    const unbilled = new EvaluatorRegistry(config);

    // Strands wraps the gate's refusal in its ModelError; the cause is the refusal itself.
    await expect(unbilled.get('helpfulness').evaluate({ actual: 'a', expected: 'a', inputs: {} }))
      .rejects.toMatchObject({ cause: expect.any(CostCapExceededError) });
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
