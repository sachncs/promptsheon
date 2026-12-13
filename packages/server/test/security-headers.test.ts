import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_SECURITY_HEADERS, setApiSecurityHeaders } from '../src/middleware/security-headers.js';

describe('API security headers', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    app.addHook('onRequest', setApiSecurityHeaders);
    app.get('/json', async () => ({ ok: true }));
    app.get('/metrics', async (_request, reply) => reply.header('cache-control', 'max-age=5').send('m 1\n'));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('marks every response as not sniffable, not framable, loading nothing and not cached', async () => {
    const response = await app.inject({ method: 'GET', url: '/json' });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('sets the headers on refusals and unknown routes too', async () => {
    const response = await app.inject({ method: 'GET', url: '/missing' });
    expect(response.statusCode).toBe(404);
    for (const [name, value] of Object.entries(API_SECURITY_HEADERS)) expect(response.headers[name]).toBe(value);
  });

  it('keeps a cache policy a route sets itself', async () => {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.headers['cache-control']).toBe('max-age=5');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
});
