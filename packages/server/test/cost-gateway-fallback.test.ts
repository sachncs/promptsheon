import { describe, expect, it } from 'vitest';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { ProviderError } from '../src/llm/provider-error.js';
import type { LlmCompleteRequest, LlmCompleteResult, LlmRouter, LlmStreamChunk } from '../src/llm/router.js';

const BILLED = { actorId: 'u1', organizationId: 'org-1' } as const;

function openSpend(): SpendGate {
  const ledger = { record: () => undefined, todayUsed: () => 0 };
  return new SpendGate({ perInvocationUsd: Infinity, orgDailyUsd: Infinity, capabilityDailyUsd: Infinity, ledger }, { allowUnpricedModels: true });
}

/** Router whose first provider is down (503); every call is recorded. */
function firstProviderDown(down: string) {
  const calls: LlmCompleteRequest[] = [];
  const fail = (req: LlmCompleteRequest): void => {
    calls.push(req);
    if (req.provider === down) throw new ProviderError({ provider: down, kind: 'server_error', message: 'unavailable', statusCode: 503 });
  };
  const router: Pick<LlmRouter, 'complete' | 'stream'> = {
    async complete(req): Promise<LlmCompleteResult> {
      fail(req);
      return { content: `from ${req.provider}/${req.model}`, promptTokens: 1, completionTokens: 1, costUsd: 0, model: req.model, stopReason: 'end_turn' };
    },
    async *stream(req): AsyncIterable<LlmStreamChunk> {
      fail(req);
      yield { text: `from ${req.provider}/${req.model}`, done: true, stopReason: 'end_turn' };
    },
  };
  return { router, calls };
}

function gateway(router: Pick<LlmRouter, 'complete' | 'stream'>, chain: FallbackChain): Gateway {
  return new Gateway({ cache: new ResponseCache(), fallback: chain, rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }), router, spend: openSpend() });
}

async function drain(stream: AsyncIterable<{ text: string }>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += chunk.text;
  return text;
}

describe('gateway fallback and caller credentials', () => {
  const callerKeyed = { prompt: 'p', model: 'm', temperature: 0, provider: 'custom', baseUrl: 'https://llm.example.test', apiKey: 'caller-key' };

  it('does not fall back to server credentials for a caller-keyed request', async () => {
    const { router, calls } = firstProviderDown('custom');
    const gw = gateway(router, new FallbackChain(['anthropic', 'openai']));

    await expect(gw.complete(callerKeyed, BILLED)).rejects.toMatchObject({ kind: 'server_error' });
    await expect(drain(gw.stream(callerKeyed, BILLED))).rejects.toMatchObject({ kind: 'server_error' });

    expect(calls.map((call) => call.provider)).toEqual(['custom', 'custom']);
  });
});
