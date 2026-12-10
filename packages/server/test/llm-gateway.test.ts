import { describe, it, expect } from 'vitest';
import { ResponseCache, FallbackChain, Gateway, RateLimiter, cacheKey, type FallbackTarget } from '../src/llm/gateway.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { computeCostUsd } from '../src/llm/pricing.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import type { FlaggedCompletion, LlmRouter, LlmStreamChunk } from '../src/llm/router.js';

/** Unlimited caps in memory, admitting unpriced test models, so these tests exercise routing rather than spend. */
function openSpend(): SpendGate {
  const ledger = { record: () => undefined, todayUsed: () => 0 };
  return new SpendGate({ perInvocationUsd: Infinity, orgDailyUsd: Infinity, capabilityDailyUsd: Infinity, ledger }, { allowUnpricedModels: true });
}

const BILLED = { actorId: 'unscoped', organizationId: 'org-test' } as const;

/** Router whose completions come from `behaviour`; these tests never stream through it. */
function stubRouter(behaviour: (provider: string) => Promise<FlaggedCompletion>): Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> {
  return {
    completeWithEstimateFlag: async (req) => behaviour(req.provider),
    stream: () => {
      throw new Error('stubRouter does not stream');
    },
  };
}

function okResult(provider: string, content = `hello from ${provider}`): FlaggedCompletion {
  return {
    content,
    promptTokens: 12,
    completionTokens: 21,
    costUsd: 0.001,
    model: 'gpt-4',
    stopReason: 'end_turn',
    usageEstimated: false,
  };
}

describe('ResponseCache', () => {
  it('caches identical requests and returns the cached entry', async () => {
    const cache = new ResponseCache();
    const request = { prompt: 'hi', model: 'gpt-4', temperature: 0.7, provider: 'openai' };
    expect(cache.get(request)).toBeNull();
    const set = cache.set({ ...request, content: 'hello', promptTokens: 1, completionTokens: 1, costUsd: 0 });
    const got = cache.get(request);
    expect(got?.content).toBe('hello');
    expect(got?.hash).toBe(set.hash);
  });

  it('produces the same hash for equivalent inputs regardless of property order', () => {
    const a = cacheKey({ prompt: 'hi', model: 'm', temperature: 0.5, provider: 'p' });
    const b = cacheKey({ temperature: 0.5, provider: 'p', model: 'm', prompt: 'hi' });
    expect(a).toBe(b);
  });

  it('different temperatures produce different hashes', () => {
    const a = cacheKey({ prompt: 'hi', model: 'm', temperature: 0.5, provider: 'p' });
    const b = cacheKey({ prompt: 'hi', model: 'm', temperature: 0.7, provider: 'p' });
    expect(a).not.toBe(b);
  });

  it('isolates entries by provider and custom endpoint', () => {
    const simulator = cacheKey({ prompt: 'hi', model: 'm', temperature: 0.5, provider: 'simulated' });
    const openai = cacheKey({ prompt: 'hi', model: 'm', temperature: 0.5, provider: 'openai' });
    const customA = cacheKey({ prompt: 'hi', model: 'm', temperature: 0.5, provider: 'custom', baseUrl: 'https://one.example/v1' });
    const customB = cacheKey({ prompt: 'hi', model: 'm', temperature: 0.5, provider: 'custom', baseUrl: 'https://two.example/v1' });
    expect(simulator).not.toBe(openai);
    expect(customA).not.toBe(customB);
  });

  it('isolates cache keys by scope', () => {
    const first = cacheKey({ prompt: 'same', model: 'm', temperature: 0, provider: 'p', scopeId: 'org-a:user-1' });
    const second = cacheKey({ prompt: 'same', model: 'm', temperature: 0, provider: 'p', scopeId: 'org-b:user-1' });
    expect(first).not.toBe(second);
  });

  it('evicts least-recently-used entries past capacity', () => {
    const cache = new ResponseCache(2);
    cache.set({ prompt: 'a', model: 'm', temperature: 0, provider: 'p', content: '', promptTokens: 0, completionTokens: 0, costUsd: 0 });
    cache.set({ prompt: 'b', model: 'm', temperature: 0, provider: 'p', content: '', promptTokens: 0, completionTokens: 0, costUsd: 0 });
    cache.set({ prompt: 'c', model: 'm', temperature: 0, provider: 'p', content: '', promptTokens: 0, completionTokens: 0, costUsd: 0 });
    expect(cache.get({ prompt: 'a', model: 'm', temperature: 0, provider: 'p' })).toBeNull();
    expect(cache.get({ prompt: 'b', model: 'm', temperature: 0, provider: 'p' })?.hash).toBeTruthy();
    expect(cache.get({ prompt: 'c', model: 'm', temperature: 0, provider: 'p' })?.hash).toBeTruthy();
  });
});

describe('RateLimiter', () => {
  it('refills tokens over time', async () => {
    const rl = new RateLimiter({ capacity: 2, refillPerSecond: 100 });
    // Drain the bucket.
    const a = rl.take('user-1', 2);
    expect(a.allowed).toBe(true);
    // Wait for refill, then take again — at 100/s refill, 30ms
    // gives back ~3 tokens which is capped at capacity=2, so the
    // post-deduction remainder is 0 but the call is allowed.
    await new Promise((r) => setTimeout(r, 30));
    const b = rl.take('user-1', 1);
    expect(b.allowed).toBe(true);
  });

  it('isolates buckets by key', () => {
    const rl = new RateLimiter({ capacity: 1, refillPerSecond: 0 });
    rl.take('a', 1);
    const b = rl.take('b', 1);
    expect(b.allowed).toBe(true);
    expect(b.state.tokensRemaining).toBe(0);
    const c = rl.take('a', 1);
    expect(c.allowed).toBe(false);
  });

  it('bounds the number of actor buckets and evicts the least recently updated bucket', () => {
    const rl = new RateLimiter({ capacity: 1, refillPerSecond: 0, maxBuckets: 2 });
    rl.take('oldest', 1);
    rl.take('newer', 1);
    expect(rl.size()).toBe(2);

    rl.take('latest', 1);

    expect(rl.size()).toBe(2);
    expect(rl.take('oldest', 1).allowed).toBe(true);
  });

  it('reports aggregate bucket churn and denied requests without actor keys', () => {
    const rl = new RateLimiter({ capacity: 1, refillPerSecond: 0, maxBuckets: 1 });
    rl.take('first', 1);
    expect(rl.take('first', 1).allowed).toBe(false);
    rl.take('second', 1);

    expect(rl.metrics()).toEqual({
      activeBuckets: 1,
      maxBuckets: 1,
      totalRequests: 3,
      deniedRequests: 1,
      bucketEvictions: 1,
    });
    expect(JSON.stringify(rl.metrics())).not.toContain('first');
  });
});

describe('Gateway', () => {
  it('streams simulator chunks and caches the completed response', async () => {
    const router = {
      async completeWithEstimateFlag(): Promise<FlaggedCompletion> { return okResult('simulated'); },
      async *stream(): AsyncIterable<LlmStreamChunk> {
        yield { text: 'hello ' };
        yield { text: 'world', done: true };
      },
    } satisfies Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'>;
    const gw = new Gateway({
    spend: openSpend(),
      cache: new ResponseCache(),
      fallback: new FallbackChain(['simulated']),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router,
    });

    const chunks = [];
    for await (const chunk of gw.stream({ prompt: 'hello', model: 'sim', temperature: 0, provider: 'simulated' }, BILLED)) chunks.push(chunk);
    expect(chunks.map((chunk) => chunk.text).join('')).toBe('hello world');
    expect(chunks.at(-1)?.done).toBe(true);

    const cached = [];
    for await (const chunk of gw.stream({ prompt: 'hello', model: 'sim', temperature: 0, provider: 'simulated' }, BILLED)) cached.push(chunk);
    expect(cached).toHaveLength(1);
    expect(cached[0]?.cacheHit).toBe(true);
    expect(cached[0]?.text).toBe('hello world');
  });

  it('honours the requested simulator before configured real-provider fallbacks', async () => {
    const providers: string[] = [];
    const gw = new Gateway({
    spend: openSpend(),
      cache: new ResponseCache(),
      fallback: new FallbackChain([{ provider: 'custom', model: 'm' }, { provider: 'anthropic', model: 'm' }, { provider: 'openai', model: 'm' }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: stubRouter(async (provider) => {
        providers.push(provider);
        return okResult(provider, '[simulation] hello');
      }),
    });

    const result = await gw.complete({
      prompt: 'hello', model: 'promptsheon-simulator', temperature: 0.2, provider: 'simulated',
    }, BILLED);

    expect(result.provider).toBe('simulated');
    expect(providers).toEqual(['simulated']);
  });

  it('returns a cached entry without calling the router', async () => {
    const cache = new ResponseCache();
    cache.set({
      prompt: 'hi', model: 'gpt-4', temperature: 0, provider: 'openai', scopeId: 'unscoped',
      content: 'cached hello', promptTokens: 1, completionTokens: 1, costUsd: 0,
    });
    let routerCalls = 0;
    const router = stubRouter(async () => {
      routerCalls += 1;
      return okResult('openai');
    });
    const gw = new Gateway({
    spend: openSpend(),
      cache,
      fallback: new FallbackChain(['openai']),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router,
    });
    const out = await gw.complete({ prompt: 'hi', model: 'gpt-4', temperature: 0, provider: 'openai' }, BILLED);
    expect(out.content).toBe('cached hello');
    expect(out.cacheHit).toBe(true);
    expect(routerCalls).toBe(0);
  });

  it('reports no spend for a cache hit even though the stored entry has a cost', async () => {
    const cache = new ResponseCache();
    cache.set({
      prompt: 'hi', model: 'gpt-4', temperature: 0, provider: 'openai', scopeId: 'unscoped',
      content: 'cached hello', promptTokens: 1, completionTokens: 1, costUsd: 0.5,
    });
    const gw = new Gateway({
    spend: openSpend(),
      cache,
      fallback: new FallbackChain(['openai']),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: stubRouter(async () => okResult('openai')),
    });
    const out = await gw.complete({ prompt: 'hi', model: 'gpt-4', temperature: 0, provider: 'openai' }, BILLED);
    expect(out.cacheHit).toBe(true);
    expect(out.costUsd).toBe(0);
  });

  it('does not reuse one actor response for another actor', async () => {
    const cache = new ResponseCache();
    let routerCalls = 0;
    const gw = new Gateway({
    spend: openSpend(),
      cache,
      fallback: new FallbackChain(['simulated']),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: stubRouter(async () => { routerCalls += 1; return okResult('simulated'); }),
    });
    const request = { prompt: 'same', model: 'm', temperature: 0, provider: 'simulated' } as const;
    await gw.complete(request, { actorId: 'actor-a', organizationId: 'org-test' });
    await gw.complete(request, { actorId: 'actor-b', organizationId: 'org-test' });
    expect(routerCalls).toBe(2);
  });

  it('falls through the chain on provider failure without caching the fallback answer', async () => {
    const cache = new ResponseCache();
    const router = stubRouter(async (provider) => {
      if (provider === 'openai') throw new Error('openai down');
      return okResult(provider);
    });
    const gw = new Gateway({
    spend: openSpend(),
      cache,
      fallback: new FallbackChain([{ provider: 'openai', model: 'm' }, { provider: 'anthropic', model: 'm' }, { provider: 'custom', model: 'm' }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router,
    });
    const out = await gw.complete({ prompt: 'p', model: 'm', temperature: 0, provider: 'openai' }, BILLED);
    expect(out.provider).toBe('anthropic');
    expect(out.cacheHit).toBe(false);
    // The caller asked for openai; an anthropic answer is never replayed as one.
    const again = await gw.complete({ prompt: 'p', model: 'm', temperature: 0, provider: 'openai' }, BILLED);
    expect(again.provider).toBe('anthropic');
    expect(again.cacheHit).toBe(false);
  });

  it('throws when all providers in the chain fail', async () => {
    const router = stubRouter(async () => {
      throw new Error('down');
    });
    const gw = new Gateway({
    spend: openSpend(),
      cache: new ResponseCache(),
      fallback: new FallbackChain([{ provider: 'openai', model: 'm' }, { provider: 'anthropic', model: 'm' }]),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router,
    });
    await expect(
      gw.complete({ prompt: 'p', model: 'm', temperature: 0, provider: 'openai' }, BILLED),
    ).rejects.toThrow(/down/);
  });

  it('throws 429 on rate-limit exhaustion', async () => {
    const router = stubRouter(async (p) => okResult(p));
    const gw = new Gateway({
    spend: openSpend(),
      cache: new ResponseCache(),
      fallback: new FallbackChain(['openai']),
      rateLimiter: new RateLimiter({ capacity: 0, refillPerSecond: 0 }),
      router,
    });
    await expect(
      gw.complete({ prompt: 'p', model: 'm', temperature: 0, provider: 'openai' }, { actorId: 'a', organizationId: 'org-test' }),
    ).rejects.toMatchObject({ statusCode: 429 });
  });

  it('opens a failing provider circuit before the next upstream call', async () => {
    let calls = 0;
    const gw = new Gateway({
    spend: openSpend(),
      cache: new ResponseCache(),
      fallback: new FallbackChain(['openai']),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: stubRouter(async () => { calls += 1; throw new Error('provider down'); }),
      circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000 },
    });
    const request = { prompt: 'circuit', model: 'm', temperature: 0, provider: 'openai' };
    await expect(gw.complete(request, BILLED)).rejects.toThrow('provider down');
    await expect(gw.complete(request, BILLED)).rejects.toThrow('provider down');
    await expect(gw.complete(request, BILLED)).rejects.toThrow('circuit open: provider:openai');
    expect(calls).toBe(2);
  });
});

describe('FallbackChain', () => {
  it('preserves declared order', () => {
    const targets = [{ provider: 'openai', model: 'a' }, { provider: 'anthropic', model: 'b' }, { provider: 'bedrock', model: 'c' }];
    expect(new FallbackChain(targets).order()).toEqual(targets);
  });

  it('rejects empty chain', () => {
    expect(() => new FallbackChain([])).toThrow();
  });
});

function gatewayWith(router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'>, providers: ReadonlyArray<FallbackTarget | string> = ['openai'], cache = new ResponseCache()) {
  return new Gateway({
    spend: openSpend(),
    cache,
    fallback: new FallbackChain(providers),
    rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
    router,
    circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000 },
  });
}

function streamRouter(chunks: LlmStreamChunk[], failure?: Error): Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> {
  return {
    completeWithEstimateFlag: async () => okResult('x'),
    async *stream() {
      for (const chunk of chunks) yield chunk;
      if (failure) throw failure;
    },
  };
}

async function drain(source: AsyncIterable<unknown>): Promise<void> {
  for await (const chunk of source) void chunk;
}

const baseRequest = { prompt: 'p', model: 'claude-haiku-5-5', temperature: 0, provider: 'openai' } as const;

describe('Gateway response integrity', () => {
  it('does not cache a response that stopped on max_tokens', async () => {
    let calls = 0;
    const gw = gatewayWith(stubRouter(async (provider) => { calls += 1; return { ...okResult(provider), stopReason: 'max_tokens' }; }));
    expect((await gw.complete(baseRequest, BILLED)).stopReason).toBe('max_tokens');
    await gw.complete(baseRequest, BILLED);
    expect(calls).toBe(2);
  });

  it('keys the cache on max_tokens', async () => {
    let calls = 0;
    const gw = gatewayWith(stubRouter(async (provider) => { calls += 1; return okResult(provider); }));
    await gw.complete({ ...baseRequest, maxTokens: 100 }, BILLED);
    await gw.complete({ ...baseRequest, maxTokens: 200 }, BILLED);
    expect(calls).toBe(2);
  });

  it('does not let a 400 open the provider circuit', async () => {
    let calls = 0;
    const gw = gatewayWith(stubRouter(async () => {
      calls += 1;
      throw new ProviderError({ provider: 'openai', kind: 'client_error', message: 'bad request', statusCode: 400 });
    }));
    for (let index = 0; index < 4; index += 1) {
      await expect(gw.complete(baseRequest, BILLED)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(calls).toBe(4);
  });

  it('opens the circuit on retryable provider failures', async () => {
    let calls = 0;
    const gw = gatewayWith(stubRouter(async () => {
      calls += 1;
      throw new ProviderError({ provider: 'openai', kind: 'overloaded', message: 'busy', statusCode: 529 });
    }));
    await expect(gw.complete(baseRequest, BILLED)).rejects.toThrow('busy');
    await expect(gw.complete(baseRequest, BILLED)).rejects.toThrow('busy');
    await expect(gw.complete(baseRequest, BILLED)).rejects.toThrow('circuit open');
    expect(calls).toBe(2);
  });

  it('stops walking the fallback chain once the caller has aborted', async () => {
    const controller = new AbortController();
    const providers: string[] = [];
    const gw = gatewayWith(stubRouter(async (provider) => {
      providers.push(provider);
      controller.abort();
      throw new Error('aborted');
    }), [{ provider: 'openai', model: 'claude-haiku-5-5' }, { provider: 'anthropic', model: 'claude-haiku-5-5' }]);
    await expect(gw.complete({ ...baseRequest, signal: controller.signal }, BILLED)).rejects.toThrow('aborted');
    expect(providers).toEqual(['openai']);
  });
});

describe('Gateway streaming accounting', () => {
  const usageChunk: LlmStreamChunk = {
    text: '', done: true, stopReason: 'end_turn', promptTokens: 1000, completionTokens: 40, cacheReadTokens: 800,
  };

  it('caches provider usage and priced cost instead of a character estimate', async () => {
    const cache = new ResponseCache();
    const gw = gatewayWith(streamRouter([{ text: 'hi' }, usageChunk]), ['openai'], cache);
    await drain(gw.stream(baseRequest, BILLED));
    const entry = cache.get({ ...baseRequest, scopeId: 'unscoped' });
    expect(entry).toMatchObject({ promptTokens: 1000, completionTokens: 40 });
    expect(entry?.costUsd).toBeCloseTo(computeCostUsd('claude-haiku-5-5', {
      inputTokens: 200, outputTokens: 40, cacheReadInputTokens: 800,
    }) ?? Number.NaN, 12);
  });

  it.each([
    ['max_tokens', [{ text: 'cut' }, { text: '', done: true, stopReason: 'max_tokens' as const }]],
    ['no final chunk', [{ text: 'cut' }]],
  ])('does not cache a stream that ended with %s', async (_label, chunks) => {
    const cache = new ResponseCache();
    await drain(gatewayWith(streamRouter(chunks), ['openai'], cache).stream(baseRequest, BILLED));
    expect(cache.get({ ...baseRequest, scopeId: 'unscoped' })).toBeNull();
  });

  it('does not cache a stream that failed after output and surfaces the error', async () => {
    const cache = new ResponseCache();
    const gw = gatewayWith(streamRouter([{ text: 'partial' }], new Error('boom')), ['openai'], cache);
    await expect(drain(gw.stream(baseRequest, BILLED))).rejects.toThrow('boom');
    expect(cache.get({ ...baseRequest, scopeId: 'unscoped' })).toBeNull();
  });
});
