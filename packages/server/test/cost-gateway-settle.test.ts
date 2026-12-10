import { afterEach, describe, expect, it } from 'vitest';
import { SpendGate, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { ProviderError } from '../src/llm/provider-error.js';
import type { LlmRouter, LlmStreamChunk } from '../src/llm/router.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';

const MODEL = 'claude-haiku-5-5';
const ORG = 'org-1';
const CAPABILITY = 'playground';
const billed = { actorId: 'u1', organizationId: ORG, capabilityId: CAPABILITY };
const paidRequest = { prompt: 'hello there, how are you today?', model: MODEL, temperature: 0, provider: 'anthropic' };

const openDbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function caps(): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
}

function gatewayWith(router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'>, spend: SpendGate, fallback = new FallbackChain([{ provider: 'anthropic', model: MODEL }])) {
  return new Gateway({ cache: new ResponseCache(), fallback, rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }), router, spend });
}

/** A router whose stream delivers text but never its final chunk. */
const truncatedStream: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = {
  completeWithEstimateFlag: async () => { throw new Error('unused'); },
  async *stream(): AsyncIterable<LlmStreamChunk> {
    yield { text: 'a partial answer that the provider produced and billed' };
    yield { text: ' before the stream ended' };
  },
};

describe('gateway streams that end without usage', () => {
  it('books an estimate when the provider stream ends without its final chunk', async () => {
    const limits = caps();
    const gateway = gatewayWith(truncatedStream, new SpendGate(limits));

    for await (const chunk of gateway.stream(paidRequest, billed)) void chunk;

    expect(limits.ledger.todayUsed(ORG, CAPABILITY)).toBeGreaterThan(0);
  });

  it('books an estimate when the consumer stops reading early', async () => {
    const limits = caps();
    const gateway = gatewayWith(truncatedStream, new SpendGate(limits));

    for await (const chunk of gateway.stream(paidRequest, billed)) {
      void chunk;
      break;
    }

    expect(limits.ledger.todayUsed(ORG, CAPABILITY)).toBeGreaterThan(0);
  });
});

describe('gateway fallback refused by the cost caps', () => {
  const outage = new ProviderError({ provider: 'anthropic', kind: 'server_error', message: 'upstream unavailable', statusCode: 503 });
  /** The fallback names a model with no verified price, which the gate refuses. */
  const unpricedFallback = new FallbackChain([{ provider: 'openai', model: 'unpriced-model' }]);
  const failingRouter: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = {
    completeWithEstimateFlag: async () => { throw outage; },
    async *stream(): AsyncIterable<LlmStreamChunk> { throw outage; },
  };

  it("reports the provider's failure, not the refusal, from a buffered call", async () => {
    const gateway = gatewayWith(failingRouter, new SpendGate(caps()), unpricedFallback);

    await expect(gateway.complete(paidRequest, billed)).rejects.toBe(outage);
  });

  it("reports the provider's failure, not the refusal, from a streamed call", async () => {
    const gateway = gatewayWith(failingRouter, new SpendGate(caps()), unpricedFallback);

    await expect((async () => { for await (const chunk of gateway.stream(paidRequest, billed)) void chunk; })()).rejects.toBe(outage);
  });
});
