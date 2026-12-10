import { describe, expect, it } from 'vitest';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { ProviderError, type ProviderErrorKind } from '../src/llm/provider-error.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import type { FlaggedCompletion, LlmRouter, LlmStreamChunk } from '../src/llm/router.js';

/** Unlimited caps in memory, admitting unpriced test models, so these tests exercise routing rather than spend. */
function openSpend(): SpendGate {
  const ledger = { record: () => undefined, todayUsed: () => 0 };
  return new SpendGate({ perInvocationUsd: Infinity, orgDailyUsd: Infinity, capabilityDailyUsd: Infinity, ledger }, { allowUnpricedModels: true });
}

const BILLED = { actorId: 'unscoped', organizationId: 'org-test' } as const;

const request = { prompt: 'p', model: 'm', temperature: 0, provider: 'openai' };

function gatewayFailingWith(kind: ProviderErrorKind) {
  const called: string[] = [];
  const fail = (provider: string) => {
    called.push(provider);
    if (provider === 'openai') throw new ProviderError({ provider, kind, message: `openai ${kind}` });
  };
  const router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = {
    async completeWithEstimateFlag(req): Promise<FlaggedCompletion> {
      fail(req.provider);
      return { content: `from ${req.provider}`, promptTokens: 1, completionTokens: 1, costUsd: 0, model: req.model, stopReason: 'end_turn', usageEstimated: false };
    },
    async *stream(req): AsyncIterable<LlmStreamChunk> {
      fail(req.provider);
      yield { text: `from ${req.provider}`, done: true, stopReason: 'end_turn' };
    },
  };
  const gateway = new Gateway({
    spend: openSpend(),
    cache: new ResponseCache(),
    fallback: new FallbackChain([{ provider: 'openai', model: 'm' }, { provider: 'anthropic', model: 'm' }]),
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
    await expect(completing.gateway.complete(request, BILLED)).rejects.toMatchObject({ kind });
    expect(completing.called).toEqual(['openai']);

    const streaming = gatewayFailingWith(kind);
    await expect(drain(streaming.gateway.stream(request, BILLED))).rejects.toMatchObject({ kind });
    expect(streaming.called).toEqual(['openai']);
  });

  it.each(['server_error', 'auth', 'configuration'] as const)('falls back to the next provider after a %s', async (kind) => {
    const completing = gatewayFailingWith(kind);
    await expect(completing.gateway.complete(request, BILLED)).resolves.toMatchObject({ provider: 'anthropic', content: 'from anthropic' });

    const streaming = gatewayFailingWith(kind);
    await expect(drain(streaming.gateway.stream(request, BILLED))).resolves.toBe('from anthropic');
    expect(streaming.called).toEqual(['openai', 'anthropic']);
  });
});
