import { describe, expect, it } from 'vitest';
import { Agent, type BaseModelConfig, type Message, type Model, type ModelStreamEvent, type StreamOptions } from '@strands-agents/sdk';
import { invokeAgent } from '../src/agents/model-call.js';
import { meteredModelFactory } from '../src/agents/spend-gated-model.js';
import { HangingModel } from './helpers/hanging-model.js';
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

describe('meteredModelFactory with a signal', () => {
  /** A model whose calls never end and ignore every cancel signal, like a provider client that cannot be aborted. */
  class DeafModel extends HangingModel {
    // eslint-disable-next-line require-yield
    override async *stream(_messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
      if (options?.cancelSignal) this.signals.push(options.cancelSignal);
      await new Promise<never>(() => undefined);
    }
  }

  const invoke = (model: Model<BaseModelConfig>) => invokeAgent(new Agent({ model, printer: false }), 'hello', { role: 'test' });

  it('aborts the model call in flight when the signal aborts, passing the signal down to the provider model', async () => {
    const hanging = new HangingModel();
    const controller = new AbortController();
    const call = invoke(meteredModelFactory({ config, injected: () => hanging, spend: undefined, scope, signal: controller.signal })());
    await expect.poll(() => hanging.calls).toBe(1);

    controller.abort();
    await expect(call).rejects.toThrow();
    expect(hanging.signals[0]?.aborted).toBe(true);
  });

  it('frees the caller at once even when the provider model ignores the cancel', async () => {
    const deaf = new DeafModel();
    const controller = new AbortController();
    const call = invoke(meteredModelFactory({ config, injected: () => deaf, spend: undefined, scope, signal: controller.signal })());
    await expect.poll(() => deaf.calls).toBe(1);

    controller.abort();
    await expect(Promise.race([call.then(() => 'answered', () => 'rejected'), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 200))]))
      .resolves.toBe('rejected');
  });

  it('refuses a call made after the signal aborted before it reaches the provider model', async () => {
    const hanging = new HangingModel();
    const controller = new AbortController();
    controller.abort();
    await expect(invoke(meteredModelFactory({ config, injected: () => hanging, spend: undefined, scope, signal: controller.signal })())).rejects.toThrow();
    expect(hanging.calls).toBe(0);
  });
});
