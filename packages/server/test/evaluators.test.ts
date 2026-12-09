import { describe, it, expect } from 'vitest';
import { buildEvaluatorRegistry, listEvaluators, getEvaluator } from '../src/evaluation/evaluators.js';
import { LLMScorer } from '../src/agents/evaluation/scorers.js';
import type { AppConfig } from '@promptsheon/shared';
import { buildTestConfig } from './helpers/config.js';

const buildConfig = (): AppConfig => buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });

describe('buildEvaluatorRegistry', () => {
  it('builds registry with 6 evaluators', () => {
    const reg = buildEvaluatorRegistry(buildConfig());
    expect(reg.size).toBe(6);
  });

  it('evaluators include the credential-free deterministic scorer', () => {
    const reg = buildEvaluatorRegistry(buildConfig());
    expect(listEvaluators(reg).sort()).toEqual([
      'coherence', 'correctness', 'deterministic', 'goal-success-rate', 'helpfulness', 'llm-judge',
    ]);
  });

  it('getEvaluator returns the right instance', () => {
    const reg = buildEvaluatorRegistry(buildConfig());
    expect(getEvaluator(reg, 'helpfulness').name).toBe('helpfulness');
  });

  it('getEvaluator throws for unknown name', () => {
    const reg = buildEvaluatorRegistry(buildConfig());
    expect(() => getEvaluator(reg, 'unknown')).toThrow(/unknown evaluator/);
  });

  it('evaluates provider-backed names deterministically in simulator mode', async () => {
    const config = buildTestConfig();
    const reg = buildEvaluatorRegistry(config);

    for (const name of ['llm-judge', 'helpfulness', 'coherence', 'correctness', 'goal-success-rate']) {
      await expect(reg.get(name)?.evaluate({ actual: 'same', expected: 'same', inputs: {} })).resolves.toMatchObject({
        score: 1,
        passed: true,
      });
    }
  });

  it('keeps the legacy scorer credential-free in simulator mode', async () => {
    const config = buildTestConfig();
    const scorer = new LLMScorer(config);

    await expect(scorer.score({ actual: '{"answer":"ok"}', expected: '{"answer":"ok"}', inputs: {} })).resolves.toMatchObject({
      score: 1,
      passed: true,
    });
  });
});
