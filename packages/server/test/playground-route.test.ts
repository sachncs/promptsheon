import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerPlaygroundRoutes } from '../src/routes/playground.js';
import type { Gateway, GatewayRequest } from '../src/llm/gateway.js';
import { testOrgContext } from './helpers/org-context.js';

describe('playground routes', () => {
  it('preserves provider connection fields across a sweep', async () => {
    const requests: GatewayRequest[] = [];
    const gateway: Pick<Gateway, 'complete'> = {
      complete: async (request) => {
        requests.push(request);
        return {
          content: 'ok',
          provider: 'custom',
          model: 'test-model',
          promptTokens: 1,
          completionTokens: 1,
          costUsd: 0,
          stopReason: 'end_turn',
          latencyMs: 1,
          cacheHit: false,
          usageEstimated: false,
        };
      },
    };
    const app = Fastify();
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
    await app.register(async (instance) => {
      // The sweep route only completes prompts through the gateway; the example host need not resolve.
      registerPlaygroundRoutes(instance, { gateway: gateway as unknown as Gateway, outboundPolicy: { allowPrivateNetworks: true } });
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/playground/sweep',
      payload: {
        base: {
          prompt: 'base',
          model: 'test-model',
          provider: 'custom',
          baseUrl: 'https://llm.example.test',
          apiKey: 'test-key',
        },
        variants: [
          { prompt: 'first', temperature: 0.1 },
          { prompt: 'second', temperature: 0.9 },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(requests).toHaveLength(2);
    expect(requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ prompt: 'first', baseUrl: 'https://llm.example.test', apiKey: 'test-key' }),
      expect.objectContaining({ prompt: 'second', baseUrl: 'https://llm.example.test', apiKey: 'test-key' }),
    ]));
    await app.close();
  });

  it.each([
    ['/api/playground/complete', { prompt: 'p', model: 'm', provider: 'custom', baseUrl: 'http://169.254.169.254/latest', apiKey: 'k' }],
    ['/api/playground/sweep', { base: { prompt: 'p', model: 'm', provider: 'custom', baseUrl: 'http://127.0.0.1:2375', apiKey: 'k' }, variants: [{ prompt: 'v' }] }],
  ])('refuses a caller-supplied base URL at a private address on %s', async (url, payload) => {
    let calls = 0;
    const gateway: Pick<Gateway, 'complete'> = { complete: async () => { calls += 1; throw new Error('must not be called'); } };
    const app = Fastify();
    registerPlaygroundRoutes(app, { gateway: gateway as unknown as Gateway, outboundPolicy: {} });

    const response = await app.inject({ method: 'POST', url, payload });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'OUTBOUND_URL_BLOCKED' } });
    expect(calls).toBe(0);
    await app.close();
  });

  it.each([
    ['/api/playground/complete', { prompt: 'p', model: 'promptsheon-simulator', provider: 'simulated' }],
    ['/api/playground/sweep', { base: { prompt: 'p', model: 'promptsheon-simulator', provider: 'simulated' }, variants: [{ prompt: 'v' }] }],
  ])('refuses the retired simulated provider on %s', async (url, payload) => {
    let calls = 0;
    const gateway: Pick<Gateway, 'complete'> = { complete: async () => { calls += 1; throw new Error('must not be called'); } };
    const app = Fastify();
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-1'); });
    registerPlaygroundRoutes(app, { gateway: gateway as unknown as Gateway, outboundPolicy: {} });

    const response = await app.inject({ method: 'POST', url, payload });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: expect.any(String) } });
    expect(calls).toBe(0);
    await app.close();
  });
});
