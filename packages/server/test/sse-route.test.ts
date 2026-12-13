import { describe, it, expect, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerSseRoutes } from '../src/routes/sse.js';
import { SseHub } from '../src/sse/hub.js';
import { testOrgContext } from './helpers/org-context.js';

describe('SSE routes', () => {
  let app: FastifyInstance | undefined;
  let hub: SseHub | undefined;

  afterEach(async () => {
    hub?.destroy();
    await app?.close();
    hub = undefined;
    app = undefined;
  });

  it('hijacks the response before opening a streaming subscription', async () => {
    app = Fastify();
    hub = new SseHub();
    app.addHook('preHandler', async (request) => {
      request.orgContext = testOrgContext('org-a');
    });
    registerSseRoutes(app, hub);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    const controller = new AbortController();
    const response = await fetch(`${address}/api/events/org:org-a`, { signal: controller.signal });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(hub.getClientCount('org-a')).toBe(1);
    controller.abort();
  });

  describe('connection caps', () => {
    /** Starts a server whose callers are the user named by the `x-test-user` header, all in org-a. */
    async function cappedServer(limits: { perPrincipal: number; total: number }): Promise<string> {
      app = Fastify();
      hub = new SseHub({ limits });
      app.addHook('preHandler', async (request) => {
        const userId = String(request.headers['x-test-user']);
        request.userId = userId;
        request.principal = { type: 'User', id: userId, orgId: 'org-a', role: 'viewer' };
        request.orgContext = testOrgContext('org-a', 'viewer', userId);
      });
      registerSseRoutes(app, hub);
      return app.listen({ host: '127.0.0.1', port: 0 });
    }

    const controllers: AbortController[] = [];
    afterEach(() => {
      for (const controller of controllers.splice(0)) controller.abort();
    });

    async function open(address: string, user: string): Promise<{ status: number; body?: unknown; controller: AbortController }> {
      const controller = new AbortController();
      controllers.push(controller);
      const response = await fetch(`${address}/api/events/org:org-a`, { headers: { 'x-test-user': user }, signal: controller.signal });
      return { status: response.status, ...(response.status === 200 ? {} : { body: await response.json() }), controller };
    }

    async function until(condition: () => boolean): Promise<void> {
      for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(condition()).toBe(true);
    }

    it('refuses a principal\'s stream past its cap with 429, and frees the slot on disconnect', async () => {
      const address = await cappedServer({ perPrincipal: 2, total: 10 });
      const first = await open(address, 'viewer-1');
      expect((await open(address, 'viewer-1')).status).toBe(200);

      const refused = await open(address, 'viewer-1');
      expect(refused.status).toBe(429);
      expect(refused.body).toEqual({ error: { code: 'TOO_MANY_STREAMS', message: expect.any(String) } });
      // Another principal is not held to the first one's cap.
      expect((await open(address, 'viewer-2')).status).toBe(200);
      expect(hub?.getClientCount('org-a')).toBe(3);

      first.controller.abort();
      await until(() => hub?.getClientCount('org-a') === 2);
      expect((await open(address, 'viewer-1')).status).toBe(200);
    });

    it('refuses any stream past the process-wide cap', async () => {
      const address = await cappedServer({ perPrincipal: 5, total: 2 });
      expect((await open(address, 'viewer-1')).status).toBe(200);
      expect((await open(address, 'viewer-2')).status).toBe(200);
      expect((await open(address, 'viewer-3')).status).toBe(429);
    });
  });
});

describe('SseHub.reserveConnection', () => {
  it('frees a slot once however often its release is called', () => {
    const hub = new SseHub({ limits: { perPrincipal: 1, total: 1 } });
    const release = hub.reserveConnection('User:a');
    expect(release).toBeDefined();
    expect(hub.reserveConnection('User:a')).toBeUndefined();
    expect(hub.reserveConnection('User:b')).toBeUndefined();
    release?.();
    release?.();
    const again = hub.reserveConnection('User:b');
    expect(again).toBeDefined();
    expect(hub.reserveConnection('User:a')).toBeUndefined();
    hub.destroy();
  });
});
