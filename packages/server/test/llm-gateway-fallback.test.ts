import { describe, expect, it } from 'vitest';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { ProviderError, type ProviderErrorKind } from '../src/llm/provider-error.js';
import type { LlmCompleteResult, LlmRouter, LlmStreamChunk } from '../src/llm/router.js';

const request = { prompt: 'p', model: 'm', temperature: 0, provider: 'openai' };

function gatewayFailingWith(kind: ProviderErrorKind) {
  const called: string[] = [];
  const fail = (provider: string) => {
    called.push(provider);
    if (provider === 'openai') throw new ProviderError({ provider, kind, message: `openai ${kind}` });
  };
  const router: Pick<LlmRouter, 'complete' | 'stream'> = {
    async complete(req): Promise<LlmCompleteResult> {
      fail(req.provider);
      return { content: `from ${req.provider}`, promptTokens: 1, completionTokens: 1, costUsd: 0, model: req.model, stopReason: 'end_turn' };
    },
    async *stream(req): AsyncIterable<LlmStreamChunk> {
      fail(req.provider);
      yield { text: `from ${req.provider}`, done: true, stopReason: 'end_turn' };
    },
  };
  const gateway = new Gateway({
    cache: new ResponseCache(),
    fallback: new FallbackChain(['openai', 'anthropic']),
    rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
    router,
  });
  return { gateway, called };
}

async function drain(stream: AsyncIterable<{ text: string }>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += chunk.text;
  return text;
}

describe('Gateway fallback', () => {
  it.each(['client_error', 'refusal', 'unexpected_output'] as const)('does not retry a %s on the next provider', async (kind) => {
    const completing = gatewayFailingWith(kind);
    await expect(completing.gateway.complete(request)).rejects.toMatchObject({ kind });
    expect(completing.called).toEqual(['openai']);

    const streaming = gatewayFailingWith(kind);
    await expect(drain(streaming.gateway.stream(request))).rejects.toMatchObject({ kind });
    expect(streaming.called).toEqual(['openai']);
  });

  it.each(['server_error', 'auth', 'configuration'] as const)('falls back to the next provider after a %s', async (kind) => {
    const completing = gatewayFailingWith(kind);
    await expect(completing.gateway.complete(request)).resolves.toMatchObject({ provider: 'anthropic', content: 'from anthropic' });

    const streaming = gatewayFailingWith(kind);
    await expect(drain(streaming.gateway.stream(request))).resolves.toBe('from anthropic');
    expect(streaming.called).toEqual(['openai', 'anthropic']);
  });
});
