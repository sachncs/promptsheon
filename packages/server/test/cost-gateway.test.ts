import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { CostCapExceededError, SpendGate, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import type { LlmCompleteRequest, FlaggedCompletion, LlmRouter, LlmStreamChunk } from '../src/llm/router.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import { buildTestDb } from './helpers/db.js';
import { registerTestPlayground } from './helpers/playground.js';
import { testOrgContext } from './helpers/org-context.js';

const MODEL = 'claude-haiku-5-5';
const ORG = 'org-1';

const openDbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function caps(orgDailyUsd = 1): CostLimitConfig {
  const db = buildTestDb();
  openDbs.push(db);
  return { perInvocationUsd: 1, orgDailyUsd, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
}

/** Router that answers every call for `costUsd`, recording what it was asked. */
function countingRouter(costUsd = 0.003) {
  const calls: LlmCompleteRequest[] = [];
  const router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = {
    async completeWithEstimateFlag(req): Promise<FlaggedCompletion> {
      calls.push(req);
      return { content: 'answer', promptTokens: 10, completionTokens: 5, costUsd, model: req.model, stopReason: 'end_turn', usageEstimated: false };
    },
    async *stream(req): AsyncIterable<LlmStreamChunk> {
      calls.push(req);
      yield { text: 'ans' };
      yield { text: 'wer', done: true, promptTokens: 1000, completionTokens: 100, stopReason: 'end_turn' };
    },
  };
  return { router, calls };
}

function gatewayWith(router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'>, spend?: SpendGate, fallback = new FallbackChain(['anthropic'])) {
  return new Gateway({
    cache: new ResponseCache(),
    fallback,
    rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
    router,
    ...(spend ? { spend } : {}),
  });
}

const paidRequest = { prompt: 'hello', model: MODEL, temperature: 0, provider: 'anthropic' };
const billed = { actorId: 'u1', organizationId: ORG, capabilityId: 'playground' };

async function drain(stream: AsyncIterable<{ text: string }>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += chunk.text;
  return text;
}

describe('gateway spend gate', () => {
  it('refuses a completion that would exceed the org daily cap without calling the provider', async () => {
    const config = caps(0.01);
    config.ledger.record(ORG, 'other', 0.01);
    const { router, calls } = countingRouter();
    const gateway = gatewayWith(router, new SpendGate(config));

    await expect(gateway.complete(paidRequest, billed)).rejects.toBeInstanceOf(CostCapExceededError);
    await expect(drain(gateway.stream(paidRequest, billed))).rejects.toBeInstanceOf(CostCapExceededError);
    expect(calls).toHaveLength(0);
  });

  it('records actual spend after a call', async () => {
    const config = caps();
    const gateway = gatewayWith(countingRouter(0.003).router, new SpendGate(config));

    await gateway.complete(paidRequest, billed);

    expect(config.ledger.todayUsed(ORG, 'playground')).toBeCloseTo(0.003, 9);
  });

  it('records the priced usage of a completed stream', async () => {
    const config = caps();
    const gateway = gatewayWith(countingRouter().router, new SpendGate(config));

    expect(await drain(gateway.stream(paidRequest, billed))).toBe('answer');

    expect(config.ledger.todayUsed(ORG)).toBeGreaterThan(0);
  });

  it('books what a provider billed for an answer it then rejected', async () => {
    const config = caps();
    const router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = {
      completeWithEstimateFlag: async () => { throw new ProviderError({ provider: 'anthropic', kind: 'refusal', message: 'no', billed: { costUsd: 0.002, promptTokens: 1, completionTokens: 1 } }); },
      stream: () => { throw new Error('unused'); },
    };

    await expect(gatewayWith(router, new SpendGate(config)).complete(paidRequest, billed)).rejects.toMatchObject({ kind: 'refusal' });

    expect(config.ledger.todayUsed(ORG)).toBeCloseTo(0.002, 9);
  });

  it('does not spend for a cache hit', async () => {
    const config = caps();
    const gateway = gatewayWith(countingRouter(0.003).router, new SpendGate(config));
    await gateway.complete(paidRequest, billed);
    config.ledger.record(ORG, 'other', 0.997);

    await expect(gateway.complete(paidRequest, billed)).resolves.toMatchObject({ cacheHit: true });
  });

  it('fails closed for a paid model without a spend gate or an organization', async () => {
    const { router, calls } = countingRouter();

    await expect(gatewayWith(router).complete(paidRequest, billed)).rejects.toBeInstanceOf(CostCapExceededError);
    await expect(gatewayWith(router, new SpendGate(caps())).complete(paidRequest, { actorId: 'u1' })).rejects.toBeInstanceOf(CostCapExceededError);
    expect(calls).toHaveLength(0);
  });

  it('gives the retired simulator no free pass: without a spend gate it is refused like any provider', async () => {
    const { router, calls } = countingRouter(0);
    const gateway = gatewayWith(router);

    await expect(gateway.complete({ ...paidRequest, provider: 'simulated', model: 'promptsheon-simulator' }, billed)).rejects.toBeInstanceOf(CostCapExceededError);
    expect(calls).toHaveLength(0);
  });

  it('lets parallel variants share the remaining headroom without overspending it', async () => {
    const config = caps(0.02);
    const { router, calls } = countingRouter(0.001);
    const gateway = gatewayWith(router, new SpendGate(config));

    const outcomes = await Promise.allSettled(Array.from({ length: 10 }, (_, i) =>
      gateway.complete({ ...paidRequest, prompt: `variant ${i}`, maxTokens: 20_000 }, billed)));

    const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(refused.length).toBeGreaterThan(0);
    expect(calls.length + refused.length).toBe(10);
  });
});

function withOrg(app: FastifyInstance): void {
  app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext(ORG); });
}

describe('gateway routes under a spent cap', () => {
  function cappedGateway() {
    const config = caps(0.01);
    config.ledger.record(ORG, 'other', 0.01);
    const { router, calls } = countingRouter();
    return { gateway: gatewayWith(router, new SpendGate(config)), calls };
  }

  it('answers 402 from the playground without calling the provider', async () => {
    const { gateway, calls } = cappedGateway();
    const app = Fastify();
    withOrg(app);
    const playground = registerTestPlayground(app, gateway, { allowPrivateNetworks: true });

    const response = await app.inject({ method: 'POST', url: '/api/playground/complete', payload: { prompt: 'p', model: MODEL, provider: 'anthropic' } });

    expect(response.statusCode).toBe(402);
    expect(response.json()).toMatchObject({ error: { code: 'COST_CAP_EXCEEDED' } });
    expect(calls).toHaveLength(0);
    await app.close();
    await playground.stop();
  });

  it.each([false, true])('answers 402 from the OpenAI-compatible route (stream: %s)', async (stream) => {
    const { gateway, calls } = cappedGateway();
    const app = Fastify();
    withOrg(app);
    registerOpenAiGatewayRoutes(app, { gateway, defaultProvider: () => 'anthropic' });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, provider: 'anthropic', stream, messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(response.statusCode).toBe(402);
    expect(response.json()).toMatchObject({ error: { code: 'COST_CAP_EXCEEDED' } });
    expect(calls).toHaveLength(0);
    await app.close();
  });
});
