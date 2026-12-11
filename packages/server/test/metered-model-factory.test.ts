import { describe, expect, it } from 'vitest';
import { meteredModelFactory } from '../src/agents/spend-gated-model.js';
import { DEFAULT_MAX_TOKENS } from '../src/llm/router.js';
import { buildTestConfig } from './helpers/config.js';

const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });
const scope = { orgId: 'org-a', capabilityId: 'test' };

describe('meteredModelFactory', () => {
  it('builds the configured model with the router default output budget', () => {
    const model = meteredModelFactory({ config, injected: undefined, spend: undefined, scope })();
    expect(model.getConfig()).toMatchObject({ modelId: 'claude-haiku-5-5', maxTokens: DEFAULT_MAX_TOKENS });
  });

  it('gives the configured model an agent\'s own output budget', () => {
    const model = meteredModelFactory({ config, injected: undefined, spend: undefined, scope, maxTokens: 16_000 })();
    expect(model.getConfig()).toMatchObject({ modelId: 'claude-haiku-5-5', maxTokens: 16_000 });
  });
});
