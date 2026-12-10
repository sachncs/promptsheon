import { describe, expect, it } from 'vitest';
import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER } from '@promptsheon/shared';
import { computeCostUsd, isPriced } from '../src/llm/pricing.js';
import { loadConfig } from '../src/config/env.js';

describe('default model', () => {
  it('has a verified price, so a default setup is not refused under the cost caps', () => {
    expect(isPriced(DEFAULT_LLM_MODEL)).toBe(true);
  });

  it('is what the server uses when no model is configured', () => {
    const saved = { provider: process.env['PROMPTSHEON_LLM_PROVIDER'], model: process.env['PROMPTSHEON_LLM_MODEL'] };
    delete process.env['PROMPTSHEON_LLM_PROVIDER'];
    delete process.env['PROMPTSHEON_LLM_MODEL'];
    try {
      const { llm } = loadConfig();
      expect(llm).toMatchObject({ defaultProvider: DEFAULT_LLM_PROVIDER, defaultModel: DEFAULT_LLM_MODEL });
      expect(isPriced(llm.defaultModel)).toBe(true);
    } finally {
      if (saved.provider !== undefined) process.env['PROMPTSHEON_LLM_PROVIDER'] = saved.provider;
      if (saved.model !== undefined) process.env['PROMPTSHEON_LLM_MODEL'] = saved.model;
    }
  });
});

describe('computeCostUsd', () => {
  it('prices Claude Haiku 5.5 per token class', () => {
    // 50k input at $0.10/MTok + 10k output at $0.50/MTok.
    expect(computeCostUsd('claude-haiku-5-5', { inputTokens: 50_000, outputTokens: 10_000 })).toBeCloseTo(0.01, 10);
    // 40k cache read at $0.01/MTok + 40k cache write at $0.125/MTok.
    expect(computeCostUsd('claude-haiku-5-5', {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 40_000,
      cacheWriteInputTokens: 40_000,
    })).toBeCloseTo(0.0054, 10);
  });

  it('switches to the long-prompt tier above 100k prompt tokens, cache included', () => {
    const atThreshold = computeCostUsd('claude-haiku-5-5', { inputTokens: 100_000, outputTokens: 0 });
    expect(atThreshold).toBeCloseTo(0.01, 10);
    const overViaCache = computeCostUsd('claude-haiku-5-5', {
      inputTokens: 100_000,
      outputTokens: 1_000,
      cacheReadInputTokens: 1,
    });
    expect(overViaCache).toBeCloseTo((100_000 * 0.5 + 1_000 * 2.5 + 1 * 0.05) / 1_000_000, 10);
  });

  it('resolves cloud-platform model ids to the provider price', () => {
    expect(computeCostUsd('global.anthropic.claude-haiku-5-5', { inputTokens: 10, outputTokens: 10 }))
      .toBe(computeCostUsd('claude-haiku-5-5', { inputTokens: 10, outputTokens: 10 }));
  });

  it('has no free price entry: the retired simulator model is unpriced', () => {
    expect(computeCostUsd('promptsheon-simulator', { inputTokens: 500, outputTokens: 500 })).toBeUndefined();
  });

  it('returns undefined for unpriced models instead of guessing', () => {
    expect(computeCostUsd('gpt-4', { inputTokens: 1, outputTokens: 1 })).toBeUndefined();
    expect(isPriced('gpt-4')).toBe(false);
    expect(isPriced('claude-haiku-5-5')).toBe(true);
  });
});
