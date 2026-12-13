import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { LlmRouter, type FlaggedCompletion, type LlmRouter as Router, type LlmStreamChunk } from '../src/llm/router.js';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import { testOrgContext } from './helpers/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { CLAUDE_MODEL_ID, sharedClaudeUrl } from './helpers/claude.js';

/** Output budget for a one-word Claude answer, adaptive thinking included. */
const CLAUDE_MAX_TOKENS = 1024;

const openDbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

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

  it('does not flag the usage Claude reports, on complete and stream', async () => {
    // Real Claude answers, replayed from recorded exchanges at the run-wide endpoint.
    const router = new LlmRouter({ anthropicApiKey: 'replayed' }, { anthropic: sharedClaudeUrl() });
    const request = { prompt: 'Reply with the single word: ready', model: CLAUDE_MODEL_ID, temperature: 0, provider: 'anthropic', maxTokens: CLAUDE_MAX_TOKENS };

    await expect(router.completeWithEstimateFlag(request)).resolves.toMatchObject({ usageEstimated: false });
    const chunks: LlmStreamChunk[] = [];
    for await (const chunk of router.stream(request)) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ done: true });
    expect(chunks.at(-1)?.usageEstimated).not.toBe(true);
    expect(chunks.at(-1)?.promptTokens).toBeGreaterThan(0);
  });

  it('keeps the plain completion shape for callers that validate it strictly', async () => {
    expect(Object.keys(await bedrockRouter().complete(bedrockRequest))).not.toContain('usageEstimated');
  });
});

/** Gateway over `router` whose spend gate admits the unpriced Bedrock model these tests call. */
function gatewayOver(router: Pick<Router, 'completeWithEstimateFlag' | 'stream'>): Gateway {
  const db = buildTestDb();
  openDbs.push(db);
  const spend = new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) }, { allowUnpricedModels: true });
  return new Gateway({ cache: new ResponseCache(), fallback: new FallbackChain(['bedrock']), rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }), router, spend });
}

const billed = { actorId: 'u1', organizationId: 'org-1', capabilityId: 'playground' };

describe('gateway usage estimation flag', () => {
  it('passes the flag through a completion and clears it on a cache hit', async () => {
    const completion: FlaggedCompletion = { content: 'a', promptTokens: 1, completionTokens: 1, costUsd: 0, model: BEDROCK_MODEL, stopReason: 'end_turn', usageEstimated: true };
    const gateway = gatewayOver({ completeWithEstimateFlag: async () => completion, stream: () => { throw new Error('unused'); } });

    await expect(gateway.complete(bedrockRequest, billed)).resolves.toMatchObject({ usageEstimated: true, cacheHit: false });
    await expect(gateway.complete(bedrockRequest, billed)).resolves.toMatchObject({ usageEstimated: false, cacheHit: true });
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
    for await (const chunk of gateway.stream(bedrockRequest, billed)) chunks.push(chunk);

    expect(chunks.at(-1)).toMatchObject({ done: true, usageEstimated: true });
  });

  it('reports the flag in the OpenAI-compatible response', async () => {
    const app = Fastify();
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
    registerOpenAiGatewayRoutes(app, { gateway: gatewayOver(bedrockRouter()), defaultProvider: () => 'bedrock' });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { model: BEDROCK_MODEL, provider: 'bedrock', messages: [{ role: 'user', content: 'hi' }] } });

    expect(response.json()).toMatchObject({ promptsheon: { usage_estimated: true } });
    await app.close();
  });
});
