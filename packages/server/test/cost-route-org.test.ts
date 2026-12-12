import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerOpenAiGatewayRoutes } from '../src/routes/openai-gateway.js';
import type { Gateway } from '../src/llm/gateway.js';
import { registerTestPlayground } from './helpers/playground.js';

/** A gateway that records whether any call reached it. */
function untouchedGateway() {
  return {
    complete: vi.fn<Gateway['complete']>(async () => { throw new Error('must not be called'); }),
    stream: vi.fn<Gateway['stream']>(async function* () { throw new Error('must not be called'); }),
  };
}

const asGateway = (stub: ReturnType<typeof untouchedGateway>) => stub as unknown as Gateway;

describe('model routes without an organization', () => {
  it.each([
    ['/api/playground/complete', { prompt: 'p', model: 'claude-haiku-5-5', provider: 'anthropic' }],
    ['/api/playground/sweep', { base: { prompt: 'p', model: 'claude-haiku-5-5', provider: 'anthropic' }, variants: [{ prompt: 'v' }] }],
  ])('answers 401 NO_ORG_CONTEXT on %s without calling the gateway', async (url, payload) => {
    const gateway = untouchedGateway();
    const app = Fastify();
    const playground = registerTestPlayground(app, asGateway(gateway));

    const response = await app.inject({ method: 'POST', url, payload });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'NO_ORG_CONTEXT' } });
    expect(gateway.complete).not.toHaveBeenCalled();
    await app.close();
    await playground.stop();
  });

  it.each([false, true])('answers 401 NO_ORG_CONTEXT on /v1/chat/completions (stream: %s) without calling the gateway', async (stream) => {
    const gateway = untouchedGateway();
    const app = Fastify();
    registerOpenAiGatewayRoutes(app, { gateway: asGateway(gateway), defaultProvider: () => 'anthropic' });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'claude-haiku-5-5', provider: 'anthropic', stream, messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'NO_ORG_CONTEXT' } });
    expect(gateway.complete).not.toHaveBeenCalled();
    expect(gateway.stream).not.toHaveBeenCalled();
    await app.close();
  });
});
