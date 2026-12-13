import { describe, expect, it } from 'vitest';
import { BedrockModel } from '@strands-agents/sdk';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from '@promptsheon/shared';
import { createModel, UnsupportedProviderError } from '../src/agents/model.js';
import { DEFAULT_MAX_TOKENS } from '../src/llm/router.js';
import { buildTestConfig } from './helpers/config.js';

/** Config on `provider` with only the given custom base URL: the test default (the replay endpoint) is dropped. */
function configFor(provider: AppConfig['llm']['defaultProvider'], customBaseUrl?: string): AppConfig {
  const config = buildTestConfig({
    defaultProvider: provider,
    defaultModel: 'test-model',
    credentials: { anthropicApiKey: 'test-key', openaiApiKey: 'test-key', customApiKey: 'test-key' },
  });
  const { baseUrls: _replayUrl, ...llm } = config.llm;
  return { ...config, llm: customBaseUrl ? { ...llm, baseUrls: { custom: customBaseUrl } } : llm };
}

describe('createModel', () => {
  // Regression: provider SDKs used to be loaded with require() inside an ESM
  // package, which always threw and silently fell back to BedrockModel.
  it('builds the real provider model for each configured provider', () => {
    expect(createModel(configFor('anthropic'))).toBeInstanceOf(AnthropicModel);
    expect(createModel(configFor('openai'))).toBeInstanceOf(OpenAIModel);
    expect(createModel(configFor('custom', 'http://127.0.0.1:9/anthropic'))).toBeInstanceOf(AnthropicModel);
    expect(createModel(configFor('custom', 'http://127.0.0.1:9'))).toBeInstanceOf(OpenAIModel);
    expect(createModel(configFor('bedrock'))).toBeInstanceOf(BedrockModel);
  });

  it('refuses the retired simulated provider', () => {
    expect(() => createModel(configFor('simulated'))).toThrow(UnsupportedProviderError);
    expect(() => createModel(configFor('anthropic'), { provider: 'simulated', modelId: 'promptsheon-simulator' })).toThrow(/unsupported LLM provider: simulated/);
  });

  it('honours a per-node provider override', () => {
    const model = createModel(configFor('openai'), { provider: 'anthropic', modelId: 'claude-haiku-5-5' });
    expect(model).toBeInstanceOf(AnthropicModel);
    expect(model.getConfig().modelId).toBe('claude-haiku-5-5');
  });

  it('pins the output budget to the node setting or the router default', () => {
    expect(createModel(configFor('anthropic'), { provider: 'anthropic', modelId: 'claude-haiku-5-5', maxTokens: 2048 }).getConfig()).toMatchObject({ maxTokens: 2048 });
    expect(createModel(configFor('anthropic')).getConfig()).toMatchObject({ maxTokens: DEFAULT_MAX_TOKENS });
    expect(createModel(configFor('bedrock')).getConfig()).toMatchObject({ maxTokens: DEFAULT_MAX_TOKENS });
  });

  it('rejects an unknown provider instead of falling back to Bedrock', () => {
    expect(() => createModel(configFor('anthropic'), { provider: 'nope', modelId: 'x' })).toThrow(UnsupportedProviderError);
  });

  it('requires a base URL for the custom provider', () => {
    expect(() => createModel(configFor('custom'))).toThrow(/requires llm.baseUrls.custom or LLM_BASE_URL/);
  });

  it('requires its own key for the custom provider', () => {
    const config = configFor('custom', 'http://127.0.0.1:9/anthropic');
    const keyless = { ...config, llm: { ...config.llm, credentials: { anthropicApiKey: 'test-key', openaiApiKey: 'test-key' } } };
    expect(() => createModel(keyless)).toThrow(/requires llm.credentials.customApiKey/);
  });
});
