import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmRouter } from '../src/llm/router.js';

const COMPLETION = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
const REQUEST = { prompt: 'hi', model: 'claude-haiku-5-5', temperature: 0 };
const PRODUCTION_POLICY = { allowPrivateNetworks: false };

/** Replaces fetch with one answering every call with a completion, and returns the spy. */
function answeringFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(COMPLETION), { status: 200 }));
}

/** The undici dispatcher fetch was called with, if any. */
function dispatcherOf(fetchSpy: ReturnType<typeof answeringFetch>): unknown {
  const init: unknown = fetchSpy.mock.calls[0]?.[1];
  return typeof init === 'object' && init !== null && 'dispatcher' in init ? init.dispatcher : undefined;
}

describe('LlmRouter configured endpoints under an outbound policy', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('connects to the configured custom base URL through the pinned dispatcher', async () => {
    const fetchSpy = answeringFetch();
    const router = new LlmRouter({ customApiKey: 'custom-key' }, { custom: 'https://gateway.example.com/v1' }, undefined, { outboundPolicy: PRODUCTION_POLICY });

    await router.complete({ ...REQUEST, provider: 'custom' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dispatcherOf(fetchSpy)).toBeDefined();
  });

  it('connects to a configured Azure OpenAI base URL through the pinned dispatcher', async () => {
    const fetchSpy = answeringFetch();
    const router = new LlmRouter({ openaiApiKey: 'azure-key' }, { openai: 'https://acme.openai.azure.com/openai/deployments/gpt' }, undefined, { outboundPolicy: PRODUCTION_POLICY });

    await router.complete({ ...REQUEST, provider: 'openai' });

    expect(dispatcherOf(fetchSpy)).toBeDefined();
  });

  it('refuses a configured custom base URL at a private address before calling it', async () => {
    const fetchSpy = answeringFetch();
    const router = new LlmRouter({ customApiKey: 'custom-key' }, { custom: 'http://169.254.169.254/v1' }, undefined, { outboundPolicy: PRODUCTION_POLICY });

    await expect(router.complete({ ...REQUEST, provider: 'custom' })).rejects.toMatchObject({ kind: 'configuration', message: expect.stringContaining('baseUrl refused') });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still calls a configured private base URL where the policy allows private networks (development)', async () => {
    const fetchSpy = answeringFetch();
    const router = new LlmRouter({ customApiKey: 'custom-key' }, { custom: 'http://127.0.0.1:4000/v1' }, undefined, { outboundPolicy: { allowPrivateNetworks: true } });

    await router.complete({ ...REQUEST, provider: 'custom' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("leaves a vendor's own API on the default dispatcher", async () => {
    const fetchSpy = answeringFetch();
    const router = new LlmRouter({ openaiApiKey: 'openai-key' }, undefined, undefined, { outboundPolicy: PRODUCTION_POLICY });

    await router.complete({ ...REQUEST, provider: 'openai' });

    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('https://api.openai.com/v1/chat/completions');
    expect(dispatcherOf(fetchSpy)).toBeUndefined();
  });
});
