import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import type { Gateway } from '../src/llm/gateway.js';
import { testOrgContext } from './helpers/org-context.js';

function gateway(content = 'simulated response') {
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
        model: 'promptsheon-simulator',
        provider: 'simulated',
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(gw.complete).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'user: hello', model: 'promptsheon-simulator', provider: 'simulated' }),
      expect.objectContaining({ actorId: 'unscoped', scopeId: 'org-1:unscoped', organizationId: 'org-1' }),
    );
    expect(response.json()).toMatchObject({
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content: 'simulated response' } }],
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
        model: 'promptsheon-simulator',
        provider: 'simulated',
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
      complete: vi.fn<Gateway['complete']>(async () => ({ content: 'x', provider: 'simulated', model: 'm', promptTokens: 1, completionTokens: 1, costUsd: 0, stopReason, cacheHit: false, latencyMs: 1, usageEstimated: false })),
      stream: vi.fn<Gateway['stream']>(async function* () {
        yield { text: 'x', provider: 'simulated', model: 'm', cacheHit: false, stopReason, done: true };
      }),
    };
    registerOpenAiGatewayRoutes(app, { gateway: asGateway(gw) });
    const payload = { model: 'm', provider: 'simulated', messages: [{ role: 'user', content: 'hi' }] };

    const plain = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
    expect(plain.json().choices[0].finish_reason).toBe(finishReason);

    const streamed = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { ...payload, stream: true } });
    expect(streamed.body).toContain(`"finish_reason":"${finishReason}"`);
  });
});
