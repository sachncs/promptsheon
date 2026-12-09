import { describe, expect, it } from 'vitest';
import { BedrockModel } from '@strands-agents/sdk';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from '@promptsheon/shared';
import { createModel, UnsupportedProviderError } from '../src/agents/model.js';
import { SimulatedModel } from '../src/agents/simulated-model.js';
import { DEFAULT_MAX_TOKENS } from '../src/llm/router.js';

function configFor(provider: AppConfig['llm']['defaultProvider'], baseUrl?: string): AppConfig {
  return {
    server: {
      port: 8080,
      host: '127.0.0.1',
      dbPath: ':memory:',
      casPath: '/tmp/promptsheon-test-cas',
      frontendPath: '',
      corsOrigin: '',
      logLevel: 'silent',
      nodeEnv: 'test',
    },
    llm: {
      defaultProvider: provider,
      defaultModel: 'test-model',
      apiKeyEnvVar: 'PROMPTSHEON_API_KEY',
      maxRetries: 0,
      timeoutMs: 1_000,
      ...(baseUrl ? { baseUrl } : {}),
      credentials: { anthropicApiKey: 'test-key', openaiApiKey: 'test-key', customApiKey: 'test-key' },
    },
    auth: { enabled: false, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 0, maxConcurrent: 1 },
  };
}

describe('createModel', () => {
  // Regression: provider SDKs used to be loaded with require() inside an ESM
  // package, which always threw and silently fell back to BedrockModel.
  it('builds the real provider model for each configured provider', () => {
    expect(createModel(configFor('anthropic'))).toBeInstanceOf(AnthropicModel);
    expect(createModel(configFor('openai'))).toBeInstanceOf(OpenAIModel);
    expect(createModel(configFor('custom', 'http://127.0.0.1:9'))).toBeInstanceOf(AnthropicModel);
    expect(createModel(configFor('bedrock'))).toBeInstanceOf(BedrockModel);
    expect(createModel(configFor('simulated'))).toBeInstanceOf(SimulatedModel);
  });

  it('honours a per-node provider override', () => {
    const model = createModel(configFor('simulated'), { provider: 'anthropic', modelId: 'claude-haiku-5-5' });
    expect(model).toBeInstanceOf(AnthropicModel);
    expect(model.getConfig().modelId).toBe('claude-haiku-5-5');
  });

  it('pins the output budget to the node setting or the router default', () => {
    expect(createModel(configFor('anthropic'), { provider: 'anthropic', modelId: 'claude-haiku-5-5', maxTokens: 2048 }).getConfig()).toMatchObject({ maxTokens: 2048 });
    expect(createModel(configFor('anthropic')).getConfig()).toMatchObject({ maxTokens: DEFAULT_MAX_TOKENS });
    expect(createModel(configFor('bedrock')).getConfig()).toMatchObject({ maxTokens: DEFAULT_MAX_TOKENS });
  });

  it('rejects an unknown provider instead of falling back to Bedrock', () => {
    expect(() => createModel(configFor('simulated'), { provider: 'nope', modelId: 'x' })).toThrow(UnsupportedProviderError);
  });

  it('requires a base URL for the custom provider', () => {
    expect(() => createModel(configFor('custom'))).toThrow(/requires llm.baseUrl/);
  });
});
