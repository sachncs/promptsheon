import { describe, expect, it } from 'vitest';
import { SpendGate, type ObservedModelCall } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { ProviderError } from '../src/llm/provider-error.js';
import type { LlmCompleteRequest, FlaggedCompletion, LlmRouter, LlmStreamChunk } from '../src/llm/router.js';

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
  const router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = {
    async completeWithEstimateFlag(req): Promise<FlaggedCompletion> {
      fail(req);
      return { content: `from ${req.provider}/${req.model}`, promptTokens: 1, completionTokens: 1, costUsd: 0, model: req.model, stopReason: 'end_turn', usageEstimated: false };
    },
    async *stream(req): AsyncIterable<LlmStreamChunk> {
      fail(req);
      yield { text: `from ${req.provider}/${req.model}`, done: true, stopReason: 'end_turn' };
    },
  };
  return { router, calls };
}

function gateway(router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'>, chain: FallbackChain): Gateway {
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

describe('gateway fallback targets', () => {
  const request = { prompt: 'p', model: 'claude-haiku-5-5', temperature: 0, provider: 'anthropic' };
  const chain = () => new FallbackChain([{ provider: 'custom', model: 'gateway-model' }, { provider: 'openai', model: 'gpt-fallback' }]);

  it('sends each fallback provider its configured model', async () => {
    const { router, calls } = firstProviderDown('anthropic');

    await gateway(router, chain()).complete(request, BILLED);

    expect(calls.map((call) => ({ provider: call.provider, model: call.model }))).toEqual([
      { provider: 'anthropic', model: 'claude-haiku-5-5' },
      { provider: 'custom', model: 'gateway-model' },
    ]);
  });

  it('reports the served provider and model', async () => {
    const { router } = firstProviderDown('anthropic');
    const gw = gateway(router, chain());

    await expect(gw.complete(request, BILLED)).resolves.toMatchObject({ provider: 'custom', model: 'gateway-model' });
    const chunks = [];
    for await (const chunk of gw.stream(request, BILLED)) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ provider: 'custom', model: 'gateway-model' });
  });

  it('does not cache an answer served by a fallback model', async () => {
    const { router, calls } = firstProviderDown('anthropic');
    const gw = gateway(router, chain());

    await gw.complete(request, BILLED);
    await drain(gw.stream(request, BILLED));
    const again = await gw.complete(request, BILLED);

    expect(again.cacheHit).toBe(false);
    expect(calls.filter((call) => call.provider === 'custom')).toHaveLength(3);
  });

  it('skips a fallback entry that repeats the requested target', async () => {
    const { router, calls } = firstProviderDown('none');

    await gateway(router, new FallbackChain([{ provider: 'anthropic', model: 'claude-haiku-5-5' }])).complete(request, BILLED);

    expect(calls).toHaveLength(1);
  });

  it('rejects a target without a provider or model', () => {
    expect(() => new FallbackChain([{ provider: 'openai', model: '' }])).toThrow();
    expect(() => new FallbackChain([])).toThrow();
  });
});

describe('gateway fallback records', () => {
  it('records each attempt, marking the fallback after a failed provider', async () => {
    const { router } = firstProviderDown('anthropic');
    const seen: ObservedModelCall[] = [];
    const ledger = { record: () => undefined, todayUsed: () => 0 };
    const spend = new SpendGate(
      { perInvocationUsd: Infinity, orgDailyUsd: Infinity, capabilityDailyUsd: Infinity, ledger },
      { allowUnpricedModels: true, observer: { observe: (call) => { seen.push(call); } } },
    );
    const gw = new Gateway({ cache: new ResponseCache(), fallback: new FallbackChain([{ provider: 'openai', model: 'gpt-fallback' }]), rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }), router, spend });

    await gw.complete({ prompt: 'p', model: 'claude-haiku-5-5', temperature: 0, provider: 'anthropic' }, BILLED);

    expect(seen.map(({ modelId, attempt, outcome }) => ({ modelId, attempt, outcome }))).toEqual([
      { modelId: 'claude-haiku-5-5', attempt: 1, outcome: 'settled' },
      { modelId: 'gpt-fallback', attempt: 2, outcome: 'settled' },
    ]);
  });
});
