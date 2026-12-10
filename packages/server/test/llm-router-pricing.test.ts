import { describe, expect, it, vi } from 'vitest';
import { LlmRouter } from '../src/llm/router.js';

const UNPRICED = { prompt: 'hello', model: 'amazon.nova-lite-v1:0', temperature: 0, provider: 'bedrock' as const };

function bedrock() {
  return vi.fn().mockResolvedValue({ output: { message: { content: [{ text: 'ok' }] } } });
}

describe('LlmRouter unpriced models', () => {
  it('refuses a model without a verified price before calling the provider', async () => {
    const send = bedrock();
    const router = new LlmRouter(undefined, undefined, { send });

    await expect(router.complete(UNPRICED)).rejects.toThrow('no verified price for amazon.nova-lite-v1:0; cost caps cannot be enforced');
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses to stream a model without a verified price before calling the provider', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const router = new LlmRouter({ openaiApiKey: 'test-key' });
    const chunks = router.stream({ prompt: 'hello', model: 'unpriced-model', temperature: 0, provider: 'openai' })[Symbol.asyncIterator]();

    await expect(chunks.next()).rejects.toThrow('no verified price for unpriced-model; cost caps cannot be enforced');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('completes an unpriced model at zero cost when explicitly allowed', async () => {
    const router = new LlmRouter(undefined, undefined, { send: bedrock() }, { allowUnpricedModels: true });

    await expect(router.complete(UNPRICED)).resolves.toMatchObject({ content: 'ok', costUsd: 0 });
  });

  it('refuses the retired simulator: its model is unpriced and its provider unknown', async () => {
    const simulated = { prompt: 'hi', model: 'promptsheon-simulator', temperature: 0, provider: 'simulated' };

    await expect(new LlmRouter().complete(simulated)).rejects.toThrow('no verified price for promptsheon-simulator');
    await expect(new LlmRouter(undefined, undefined, undefined, { allowUnpricedModels: true }).complete(simulated)).rejects.toThrow('unknown provider: simulated');
  });

  it('prices a model in the price table', async () => {

    const send = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: 'ok' }] } },
      usage: { inputTokens: 1_000, outputTokens: 1_000 },
    });
    const priced = await new LlmRouter(undefined, undefined, { send }).complete({ ...UNPRICED, model: 'claude-haiku-5-5' });
    expect(priced.costUsd).toBeCloseTo((1_000 * 0.1 + 1_000 * 0.5) / 1_000_000, 9);
  });

  it('refuses a request base URL at a private address under an outbound policy, before calling it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const router = new LlmRouter(undefined, undefined, undefined, { outboundPolicy: {} });
    const request = { prompt: 'hi', model: 'claude-haiku-5-5', temperature: 0, provider: 'custom' as const, apiKey: 'k', baseUrl: 'http://169.254.169.254' };

    await expect(router.complete(request)).rejects.toMatchObject({ kind: 'configuration', message: expect.stringContaining('baseUrl refused') });
    await expect(router.probe({ provider: 'custom', model: 'm', apiKey: 'k', baseUrl: 'http://127.0.0.1:2375' })).rejects.toThrow('baseUrl refused');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
