import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { LlmRouter, type FlaggedCompletion, type LlmRouter as Router, type LlmStreamChunk } from '../src/llm/router.js';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import { testOrgContext } from './helpers/org-context.js';

const BEDROCK_MODEL = 'amazon.nova-lite-v1:0';

function bedrockRouter(usage?: { inputTokens: number; outputTokens: number }): LlmRouter {
  const send = vi.fn().mockResolvedValue({ output: { message: { content: [{ text: 'answer' }] } }, stopReason: 'end_turn', ...(usage ? { usage } : {}) });
  return new LlmRouter(undefined, undefined, { send }, { allowUnpricedModels: true });
}

const bedrockRequest = { prompt: 'hello', model: BEDROCK_MODEL, temperature: 0, provider: 'bedrock' };

describe('router usage estimation flag', () => {
  it('flags usage as estimated when the provider omits it', async () => {
    await expect(bedrockRouter().completeWithEstimateFlag(bedrockRequest)).resolves.toMatchObject({ usageEstimated: true });
  });

  it('does not flag provider-reported usage', async () => {
    await expect(bedrockRouter({ inputTokens: 3, outputTokens: 1 }).completeWithEstimateFlag(bedrockRequest)).resolves.toMatchObject({ usageEstimated: false, promptTokens: 3 });
  });

  it('flags the simulator, whose counts are always estimates, on complete and stream', async () => {
    const router = new LlmRouter();
    const request = { prompt: 'hello', model: 'promptsheon-simulator', temperature: 0, provider: 'simulated' };

    await expect(router.completeWithEstimateFlag(request)).resolves.toMatchObject({ usageEstimated: true });
    const chunks: LlmStreamChunk[] = [];
    for await (const chunk of router.stream(request)) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ done: true, usageEstimated: true });
  });

  it('keeps the plain completion shape for callers that validate it strictly', async () => {
    expect(Object.keys(await bedrockRouter().complete(bedrockRequest))).not.toContain('usageEstimated');
  });
});

function gatewayOver(router: Pick<Router, 'completeWithEstimateFlag' | 'stream'>): Gateway {
  return new Gateway({ cache: new ResponseCache(), fallback: new FallbackChain(['simulated']), rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }), router });
}

const simulated = { prompt: 'p', model: 'promptsheon-simulator', temperature: 0, provider: 'simulated' };

describe('gateway usage estimation flag', () => {
  it('passes the flag through a completion and clears it on a cache hit', async () => {
    const completion: FlaggedCompletion = { content: 'a', promptTokens: 1, completionTokens: 1, costUsd: 0, model: 'promptsheon-simulator', stopReason: 'end_turn', usageEstimated: true };
    const gateway = gatewayOver({ completeWithEstimateFlag: async () => completion, stream: () => { throw new Error('unused'); } });

    await expect(gateway.complete(simulated)).resolves.toMatchObject({ usageEstimated: true, cacheHit: false });
    await expect(gateway.complete(simulated)).resolves.toMatchObject({ usageEstimated: false, cacheHit: true });
  });

  it('flags a streamed answer whose final chunk carried no usage', async () => {
    const gateway = gatewayOver({
      completeWithEstimateFlag: async () => { throw new Error('unused'); },
      async *stream(): AsyncIterable<LlmStreamChunk> {
        yield { text: 'a' };
        yield { text: 'b', done: true, stopReason: 'end_turn' };
      },
    });
    const chunks = [];
    for await (const chunk of gateway.stream(simulated)) chunks.push(chunk);

    expect(chunks.at(-1)).toMatchObject({ done: true, usageEstimated: true });
  });

  it('reports the flag in the OpenAI-compatible response', async () => {
    const app = Fastify();
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
    registerOpenAiGatewayRoutes(app, { gateway: gatewayOver(new LlmRouter()) });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { model: 'promptsheon-simulator', provider: 'simulated', messages: [{ role: 'user', content: 'hi' }] } });

    expect(response.json()).toMatchObject({ promptsheon: { usage_estimated: true } });
    await app.close();
  });
});
