import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ADDRESS_RATE_LIMIT_MULTIPLIER,
  buildRateLimitOptions,
  createPrincipalRateLimitHook,
} from '../src/composition.js';

const LIMIT = 2;
const ADDRESS_LIMIT = LIMIT * ADDRESS_RATE_LIMIT_MULTIPLIER;

/**
 * Mirrors the server's boot order: the address limiter is registered first,
 * then the authentication hook identifies (or rejects) the caller from its
 * credential, then the per-principal limiter runs.
 */
async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(rateLimit, buildRateLimitOptions(LIMIT));
  app.addHook('preHandler', async (request, reply) => {
    const user = request.headers['x-test-user'];
    const system = request.headers['x-test-system'];
    if (typeof user === 'string') request.principal = { type: 'User', id: user, orgId: 'org-1', role: 'viewer' };
    else if (typeof system === 'string') request.principal = { type: 'System', id: system };
    else if (request.url !== '/health') return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'no' } });
    return undefined;
  });
  app.addHook('preHandler', createPrincipalRateLimitHook(app, LIMIT));
  app.get('/ping', async () => ({ ok: true }));
  app.get('/health', async () => ({ ok: true }));
  await app.ready();
  return app;
}

async function statuses(
  app: FastifyInstance,
  count: number,
  options: { url?: string; headers?: Record<string, string>; remoteAddress?: string } = {},
): Promise<number[]> {
  const codes: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const response = await app.inject({
      method: 'GET',
      url: options.url ?? '/ping',
      headers: options.headers ?? {},
      remoteAddress: options.remoteAddress ?? '127.0.0.1',
    });
    codes.push(response.statusCode);
  }
  return codes;
}

describe('request rate limiting', () => {
  let app: FastifyInstance;
  afterEach(async () => { await app.close(); });

  it('gives each authenticated user behind one address a separate budget', async () => {
    app = await buildApp();
    expect(await statuses(app, LIMIT + 1, { headers: { 'x-test-user': 'alice' } })).toEqual([200, 200, 429]);
    expect(await statuses(app, LIMIT, { headers: { 'x-test-user': 'bob' } })).toEqual([200, 200]);
  });

  it('limits callers without a principal on public paths by address', async () => {
    app = await buildApp();
    expect(await statuses(app, LIMIT + 1, { url: '/health' })).toEqual([200, 200, 429]);
  });

  it('limits requests the authentication hook rejects by address', async () => {
    app = await buildApp();
    const codes = await statuses(app, ADDRESS_LIMIT + 1);
    expect(codes.slice(0, ADDRESS_LIMIT).every((code) => code === 401)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it('gives a system principal a separate budget per address', async () => {
    app = await buildApp();
    const headers = { 'x-test-system': 'admin-1' };
    expect(await statuses(app, LIMIT + 1, { headers, remoteAddress: '10.0.0.1' })).toEqual([200, 200, 429]);
    expect(await statuses(app, LIMIT, { headers, remoteAddress: '10.0.0.2' })).toEqual([200, 200]);
  });
});
