import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';

function gateway(content = 'simulated response') {
  return {
    complete: vi.fn(async (request: { prompt: string; model: string; provider: string }) => ({
      content,
      provider: request.provider,
      model: request.model,
      promptTokens: 4,
      completionTokens: 3,
      costUsd: 0,
      cacheHit: false,
      latencyMs: 1,
    })),
    stream: vi.fn(async function* (request: { model: string; provider: string }) {
      yield { text: content.slice(0, 4), provider: request.provider, model: request.model, cacheHit: false };
      yield { text: content.slice(4), provider: request.provider, model: request.model, cacheHit: false, done: true };
    }),
  } as never;
}

describe('OpenAI-compatible gateway route', () => {
  it('maps chat messages to a validated gateway request', async () => {
    const app = Fastify();
    const gw = gateway();
    registerOpenAiGatewayRoutes(app, { gateway: gw });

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
      expect.objectContaining({ actorId: 'unscoped', scopeId: 'unscoped:unscoped' }),
    );
    expect(response.json()).toMatchObject({
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content: 'simulated response' } }],
    });
  });

  it('returns an OpenAI-compatible SSE response for streamed requests', async () => {
    const app = Fastify();
    const gw = gateway('streamed');
    registerOpenAiGatewayRoutes(app, { gateway: gw });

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
    const app = Fastify();
    const gw = gateway();
    registerOpenAiGatewayRoutes(app, { gateway: gw });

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
    const app = Fastify();
    const gw = {
      complete: vi.fn(async () => ({ content: 'x', provider: 'simulated', model: 'm', promptTokens: 1, completionTokens: 1, costUsd: 0, stopReason, cacheHit: false, latencyMs: 1 })),
      stream: vi.fn(async function* () {
        yield { text: 'x', provider: 'simulated', model: 'm', cacheHit: false, stopReason, done: true };
      }),
    } as never;
    registerOpenAiGatewayRoutes(app, { gateway: gw });
    const payload = { model: 'm', provider: 'simulated', messages: [{ role: 'user', content: 'hi' }] };

    const plain = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
    expect(plain.json().choices[0].finish_reason).toBe(finishReason);

    const streamed = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { ...payload, stream: true } });
    expect(streamed.body).toContain(`"finish_reason":"${finishReason}"`);
  });
});
