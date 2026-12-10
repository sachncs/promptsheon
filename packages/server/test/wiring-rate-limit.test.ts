import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRateLimitOptions } from '../src/composition.js';

const LIMIT = 2;

/**
 * Mirrors the server's boot order: the limiter is registered before the
 * authentication hook, which identifies the caller from its credential.
 */
async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(rateLimit, buildRateLimitOptions(LIMIT));
  app.addHook('preHandler', async (request) => {
    const user = request.headers['x-test-user'];
    if (typeof user === 'string') request.principal = { type: 'User', id: user, orgId: 'org-1', role: 'viewer' };
  });
  app.get('/ping', async () => ({ ok: true }));
  await app.ready();
  return app;
}

async function statuses(app: FastifyInstance, count: number, headers: Record<string, string> = {}): Promise<number[]> {
  const codes: number[] = [];
  for (let index = 0; index < count; index += 1) {
    codes.push((await app.inject({ method: 'GET', url: '/ping', headers })).statusCode);
  }
  return codes;
}

describe('request rate limiting', () => {
  let app: FastifyInstance;
  afterEach(async () => { await app.close(); });

  it('gives each authenticated user behind one address a separate budget', async () => {
    app = await buildApp();
    expect(await statuses(app, LIMIT + 1, { 'x-test-user': 'alice' })).toEqual([200, 200, 429]);
    expect(await statuses(app, LIMIT, { 'x-test-user': 'bob' })).toEqual([200, 200]);
  });

  it('limits unauthenticated callers by address', async () => {
    app = await buildApp();
    expect(await statuses(app, LIMIT + 1)).toEqual([200, 200, 429]);
  });
});
