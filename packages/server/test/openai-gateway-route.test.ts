import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import { LlmRouter } from '../src/llm/router.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { testOrgContext } from './helpers/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { CLAUDE_MODEL_ID } from './helpers/claude.js';

/** Gateway stand-in for route-mapping checks: it echoes the request back with fixed content and never reaches a model. */
function gateway(content = 'gateway response') {
  return {
    complete: vi.fn<Gateway['complete']>(async (request) => ({
      content,
      provider: request.provider,
      model: request.model,
      promptTokens: 4,
      completionTokens: 3,
      costUsd: 0,
      stopReason: 'end_turn',
      cacheHit: false,
      latencyMs: 1,
      usageEstimated: false,
    })),
    stream: vi.fn<Gateway['stream']>(async function* (request) {
      yield { text: content.slice(0, 4), provider: request.provider, model: request.model, cacheHit: false };
      yield { text: content.slice(4), provider: request.provider, model: request.model, cacheHit: false, done: true };
    }),
  };
}

/** The chat-completions route only completes and streams through the gateway. */
function asGateway(stub: Pick<Gateway, 'complete' | 'stream'>): Gateway {
  return stub as unknown as Gateway;
}

/** A Fastify app whose requests are authenticated for one organization. */
function orgApp() {
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
  return app;
}

describe('OpenAI-compatible gateway route', () => {
  it('maps chat messages to a validated gateway request', async () => {
    const app = orgApp();
    const gw = gateway();
    registerOpenAiGatewayRoutes(app, { gateway: asGateway(gw) });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: CLAUDE_MODEL_ID,
        provider: 'anthropic',
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(gw.complete).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'user: hello', model: CLAUDE_MODEL_ID, provider: 'anthropic' }),
      expect.objectContaining({ actorId: 'unscoped', scopeId: 'org-1:unscoped', organizationId: 'org-1' }),
    );
    expect(response.json()).toMatchObject({
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content: 'gateway response' } }],
    });
  });

  it('returns an OpenAI-compatible SSE response for streamed requests', async () => {
    const app = orgApp();
    const gw = gateway('streamed');
    registerOpenAiGatewayRoutes(app, { gateway: asGateway(gw) });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: CLAUDE_MODEL_ID,
        provider: 'anthropic',
        stream: true,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('data: [DONE]');
    expect(response.body).toContain('"content":"stre"');
    expect(response.body).toContain('"content":"amed"');
    expect(gw.stream).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'user: hello', stream: true }),
      expect.objectContaining({ actorId: 'unscoped' }),
    );
  });

  it('refuses the retired simulated provider before invoking the gateway', async () => {
    const app = orgApp();
    const gw = gateway();
    registerOpenAiGatewayRoutes(app, { gateway: asGateway(gw) });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'promptsheon-simulator', provider: 'simulated', messages: [{ role: 'user', content: 'hello' }] },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: expect.any(String) } });
    expect(gw.complete).not.toHaveBeenCalled();
    expect(gw.stream).not.toHaveBeenCalled();
  });

  it('answers a chat completion through the real gateway and Claude, booking its cost', async () => {
    const db = buildTestDb();
    const ledger = new SqliteCostLedger(db);
    // The production gateway and router; Claude answers from the run-wide recorded exchanges.
    const real = new Gateway({
      cache: new ResponseCache(),
      fallback: new FallbackChain(['anthropic']),
      rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
      router: new LlmRouter({ anthropicApiKey: 'replayed' }),
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
    });
    const app = orgApp();
    registerOpenAiGatewayRoutes(app, { gateway: real });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: CLAUDE_MODEL_ID, provider: 'anthropic', temperature: 0, messages: [{ role: 'user', content: 'Reply with the single word: ready' }] },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { choices: Array<{ message: { content: string }; finish_reason: string }> };
    expect(body.choices[0]?.message.content.trim().length).toBeGreaterThan(0);
    expect(body.choices[0]?.finish_reason).toBe('stop');
    expect(ledger.todayUsed('org-1')).toBeGreaterThan(0);
    await app.close();
    db.close();
  });

  it('rejects malformed requests before invoking the gateway', async () => {
    const app = orgApp();
    const gw = gateway();
    registerOpenAiGatewayRoutes(app, { gateway: asGateway(gw) });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { model: 'm' } });

    expect(response.statusCode).toBe(422);
    expect(gw.complete).not.toHaveBeenCalled();
  });
});

describe('OpenAI-compatible gateway finish_reason', () => {
  const stopCases = [
    ['max_tokens', 'length'],
    ['refusal', 'content_filter'],
    ['content_filter', 'content_filter'],
    ['end_turn', 'stop'],
  ] as const;

  it.each(stopCases)('maps stop reason %s to finish_reason %s', async (stopReason, finishReason) => {
    const app = orgApp();
    const gw = {
      complete: vi.fn<Gateway['complete']>(async () => ({ content: 'x', provider: 'anthropic', model: 'm', promptTokens: 1, completionTokens: 1, costUsd: 0, stopReason, cacheHit: false, latencyMs: 1, usageEstimated: false })),
      stream: vi.fn<Gateway['stream']>(async function* () {
        yield { text: 'x', provider: 'anthropic', model: 'm', cacheHit: false, stopReason, done: true };
      }),
    };
    registerOpenAiGatewayRoutes(app, { gateway: asGateway(gw) });
    const payload = { model: 'm', provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }] };

    const plain = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
    expect(plain.json().choices[0].finish_reason).toBe(finishReason);

    const streamed = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { ...payload, stream: true } });
    expect(streamed.body).toContain(`"finish_reason":"${finishReason}"`);
  });
});
