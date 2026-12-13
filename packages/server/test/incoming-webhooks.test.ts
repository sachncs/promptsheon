import { createHmac, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotFoundError } from '@promptsheon/shared';
import { AuditChain } from '../src/audit/chain.js';
import { DurableExecutionService, UserQuotaExceededError } from '../src/application/durable-execution-service.js';
import {
  IncomingWebhookService,
  incomingWebhookSecretName,
  type IncomingWebhookServiceDeps,
} from '../src/application/incoming-webhook-service.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo, ExecutionQueueCapacityError } from '../src/repos/execution-job.js';
import { IncomingWebhookRepo } from '../src/repos/incoming-webhook.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import type { ApiKeyRepo } from '../src/repos/api-key.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { MAX_DELIVERY_BYTES, registerIncomingWebhookRoutes } from '../src/routes/webhooks-incoming.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const WORKSPACE_A = '11111111-1111-4111-8111-11111111111a';
const WORKSPACE_B = '11111111-1111-4111-8111-11111111111b';
const AGENT = 'a'.repeat(64);
const OTHER_AGENT = 'b'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;

function seed(db: Database.Database): void {
  db.pragma('foreign_keys = ON');
  db.prepare("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES ('admin-user', 'admin@example.test', 'Admin', 'admin', '2026-01-01', '2026-01-01')").run();
  for (const [org, workspace] of [[ORG_A, WORKSPACE_A], [ORG_B, WORKSPACE_B]] as const) {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')").run(org, org, org);
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'ws', '', ?, '2026-01-01', '2026-01-01')").run(workspace, org);
  }
}

/** Agent lookup: AGENT is in every workspace, OTHER_AGENT only in workspace A. */
const agents: IncomingWebhookServiceDeps['agents'] = {
  get: async (workspaceId, hash) => {
    if (hash === AGENT || (workspaceId === WORKSPACE_A && hash === OTHER_AGENT)) return {};
    throw new NotFoundError('agent specification', hash);
  },
};

function durableExecutions(db: Database.Database): DurableExecutionService {
  return new DurableExecutionService(
    new ExecutionJobRepo(db),
    { get: async () => { throw new Error('the worker is not started'); } },
    { execute: async () => ({}) },
    new ExecutionCheckpointRepo(db),
  );
}

function buildService(db: Database.Database, executions: IncomingWebhookServiceDeps['executions'] = durableExecutions(db)): IncomingWebhookService {
  return new IncomingWebhookService({
    repo: new IncomingWebhookRepo(db),
    vault: new VaultRepo(db, new LocalKms(db)),
    workspaces: new WorkspaceRepo(db),
    agents,
    executions,
  });
}

const ADMIN = { 'x-test-admin': 'yes' };

/**
 * An app with authentication on, as in production, so only a delivery's
 * signature can admit it. Admin requests carry a test header in place of a key.
 */
async function buildApp(db: Database.Database, service = buildService(db), organizationId = ORG_A): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  const noKeys = { findByKeyHash: () => null, updateLastUsed: () => undefined } as unknown as ApiKeyRepo;
  const authenticate = authMiddleware({ ...buildTestConfig(), auth: { enabled: true, jwtSecret: 'x'.repeat(32) } }, noKeys);
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers['x-test-admin'] === 'yes') {
      request.userId = 'admin-user';
      request.orgContext = testOrgContext(organizationId, 'admin', 'admin-user');
      return;
    }
    await authenticate(request, reply);
  });
  // A route outside the receive scope, to prove it keeps the default JSON parser.
  app.post('/api/echo', async (request) => ({ isBuffer: Buffer.isBuffer(request.body), body: request.body }));
  await registerIncomingWebhookRoutes(app, { service, auditChain: new AuditChain(db) });
  await app.ready();
  return app;
}

function sign(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

async function createWebhook(app: FastifyInstance, overrides: Record<string, unknown> = {}): Promise<{ id: string; secret: string; url: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/incoming-webhooks',
    headers: ADMIN,
    payload: { workspaceId: WORKSPACE_A, label: 'Deploys', agentHash: AGENT, events: ['push'], inputMapping: { ref: 'ref', author: 'pusher.name' }, ...overrides },
  });
  expect(response.statusCode, response.body).toBe(201);
  const body = response.json<{ webhook: { id: string }; secret: string; url: string }>();
  return { id: body.webhook.id, secret: body.secret, url: body.url };
}

function deliver(app: FastifyInstance, url: string, options: { body: string; signature?: string; event?: string; headers?: Record<string, string> }) {
  return app.inject({
    method: 'POST',
    url,
    headers: {
      'content-type': 'application/json',
      ...(options.signature === undefined ? {} : { 'x-webhook-signature': options.signature }),
      'x-webhook-event': options.event ?? 'push',
      ...options.headers,
    },
    payload: options.body,
  });
}

interface JobRow { organization_id: string; workspace_id: string; agent_hash: string; input_json: string }

function jobs(db: Database.Database): JobRow[] {
  return db.prepare('SELECT organization_id, workspace_id, agent_hash, input_json FROM execution_jobs').all() as JobRow[];
}

describe('incoming webhooks', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = buildTestDb();
    seed(db);
    app = await buildApp(db);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('management', () => {
    it('returns the signing secret once, keeps it in the organization vault, and never lists it', async () => {
      const { id, secret, url } = await createWebhook(app);

      expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
      expect(url).toBe(`/api/webhooks/incoming/${id}`);
      expect(new VaultRepo(db, new LocalKms(db)).resolve(ORG_A, incomingWebhookSecretName(id))).toBe(secret);
      const listed = await app.inject({ method: 'GET', url: '/api/incoming-webhooks', headers: ADMIN });
      expect(listed.json().webhooks).toHaveLength(1);
      expect(listed.body).not.toContain(secret);
    });

    it('refuses a workspace or agent the organization cannot run', async () => {
      const otherWorkspace = await app.inject({ method: 'POST', url: '/api/incoming-webhooks', headers: ADMIN, payload: { workspaceId: WORKSPACE_B, label: 'x', agentHash: AGENT, events: ['push'] } });
      expect(otherWorkspace.statusCode).toBe(422);
      expect(otherWorkspace.json().error).toEqual({ code: 'INVALID_TARGET', message: 'workspace not found' });
      const unknownAgent = await app.inject({ method: 'POST', url: '/api/incoming-webhooks', headers: ADMIN, payload: { workspaceId: WORKSPACE_A, label: 'x', agentHash: 'c'.repeat(64), events: ['push'] } });
      expect(unknownAgent.json().error).toEqual({ code: 'INVALID_TARGET', message: 'agent not found in workspace' });
      expect(new IncomingWebhookRepo(db).listByOrg(ORG_A)).toEqual([]);
    });

    it('rejects input mappings that would reach an object prototype or are not dotted paths', async () => {
      for (const inputMapping of [{ constructor: 'a' }, { ref: '__proto__.polluted' }, { ref: 'a..b' }, { 'not-an-identifier': 'a' }]) {
        const response = await app.inject({ method: 'POST', url: '/api/incoming-webhooks', headers: ADMIN, payload: { workspaceId: WORKSPACE_A, label: 'x', agentHash: AGENT, events: ['push'], inputMapping } });
        expect(response.statusCode, JSON.stringify(inputMapping)).toBeGreaterThanOrEqual(400);
        expect(response.statusCode).toBeLessThan(500);
      }
      // JSON.parse makes "__proto__" an own key; the schema must still refuse it.
      const raw = await app.inject({
        method: 'POST',
        url: '/api/incoming-webhooks',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        payload: `{"workspaceId":"${WORKSPACE_A}","label":"x","agentHash":"${AGENT}","events":["push"],"inputMapping":{"__proto__":"a"}}`,
      });
      expect(raw.statusCode).toBeGreaterThanOrEqual(400);
      expect(new IncomingWebhookRepo(db).listByOrg(ORG_A)).toEqual([]);
    });

    it("hides one organization's webhooks from another", async () => {
      const { id } = await createWebhook(app);
      const other = await buildApp(db, buildService(db), ORG_B);
      try {
        expect((await other.inject({ method: 'GET', url: '/api/incoming-webhooks', headers: ADMIN })).json().webhooks).toEqual([]);
        for (const request of [
          { method: 'PUT' as const, url: `/api/incoming-webhooks/${id}`, payload: { active: false } },
          { method: 'POST' as const, url: `/api/incoming-webhooks/${id}/rotate-secret` },
          { method: 'GET' as const, url: `/api/incoming-webhooks/${id}/deliveries` },
          { method: 'DELETE' as const, url: `/api/incoming-webhooks/${id}` },
        ]) {
          expect((await other.inject({ ...request, headers: ADMIN })).statusCode, `${request.method} ${request.url}`).toBe(404);
        }
      } finally {
        await other.close();
      }
      expect(new IncomingWebhookRepo(db).get(id, ORG_A)?.active).toBe(true);
    });

    it('deletes the signing secret with the webhook and audits each change', async () => {
      const { id } = await createWebhook(app);
      await app.inject({ method: 'POST', url: `/api/incoming-webhooks/${id}/rotate-secret`, headers: ADMIN });
      expect((await app.inject({ method: 'DELETE', url: `/api/incoming-webhooks/${id}`, headers: ADMIN })).statusCode).toBe(204);

      expect(new VaultRepo(db, new LocalKms(db)).resolve(ORG_A, incomingWebhookSecretName(id))).toBeNull();
      const actions = (db.prepare('SELECT action FROM audit_entries ORDER BY action').all() as Array<{ action: string }>).map((entry) => entry.action);
      expect(actions).toEqual(['incoming_webhook.create', 'incoming_webhook.delete', 'incoming_webhook.rotate_secret']);
    });

    it('re-checks the agent when an update changes it', async () => {
      const { id } = await createWebhook(app);
      const unknown = await app.inject({ method: 'PUT', url: `/api/incoming-webhooks/${id}`, headers: ADMIN, payload: { agentHash: 'c'.repeat(64) } });
      expect(unknown.statusCode).toBe(422);
      const moved = await app.inject({ method: 'PUT', url: `/api/incoming-webhooks/${id}`, headers: ADMIN, payload: { agentHash: OTHER_AGENT } });
      expect(moved.json().agentHash).toBe(OTHER_AGENT);
    });
  });

  describe('delivery', () => {
    it('enqueues the agent with the mapped inputs, without an API key', async () => {
      const { id, secret, url } = await createWebhook(app);
      const body = JSON.stringify({ ref: 'refs/heads/main', pusher: { name: 'dana' }, ignored: true });

      const response = await deliver(app, url, { body, signature: sign(secret, body), headers: { 'x-webhook-event-id': 'evt-1' } });

      expect(response.statusCode, response.body).toBe(202);
      const [job] = jobs(db);
      expect(job).toMatchObject({ organization_id: ORG_A, workspace_id: WORKSPACE_A, agent_hash: AGENT });
      expect(JSON.parse(job?.input_json ?? '')).toEqual({ ref: 'refs/heads/main', author: 'dana' });
      const deliveries = await app.inject({ method: 'GET', url: `/api/incoming-webhooks/${id}/deliveries`, headers: ADMIN });
      expect(deliveries.json().deliveries).toEqual([
        expect.objectContaining({ eventType: 'push', eventId: 'evt-1', executionJobId: response.json().executionJobId }),
      ]);
    });

    it('passes the whole payload when the webhook maps no inputs', async () => {
      const { secret, url } = await createWebhook(app, { inputMapping: {} });
      const body = JSON.stringify({ ref: 'main', nested: { a: 1 } });
      expect((await deliver(app, url, { body, signature: sign(secret, body) })).statusCode).toBe(202);
      expect(JSON.parse(jobs(db)[0]?.input_json ?? '')).toEqual({ ref: 'main', nested: { a: 1 } });
    });

    it('refuses a replayed delivery, across server instances', async () => {
      const { secret, url } = await createWebhook(app);
      const body = JSON.stringify({ ref: 'main' });
      const signature = sign(secret, body);
      expect((await deliver(app, url, { body, signature })).statusCode).toBe(202);

      const restarted = await buildApp(db);
      try {
        // A new event id does not make a captured request new: the signature is what is remembered.
        const replay = await deliver(restarted, url, { body, signature, headers: { 'x-webhook-event-id': 'fresh' } });
        expect(replay.statusCode).toBe(409);
        expect(replay.json().error.code).toBe('REPLAY_DETECTED');
      } finally {
        await restarted.close();
      }
      expect(jobs(db)).toHaveLength(1);
    });

    it.each([
      ['no signature', 'none', 401, 'MISSING_SIGNATURE'],
      ['a malformed signature header', 'malformed', 401, 'INVALID_SIGNATURE'],
      ['a signature made with another secret', 'foreign', 401, 'INVALID_SIGNATURE'],
      ['a timestamp outside the tolerance', 'stale', 401, 'INVALID_SIGNATURE'],
    ] as const)('refuses a delivery with %s', async (_label, kind, status, code) => {
      const { secret, url } = await createWebhook(app);
      const body = JSON.stringify({ ref: 'main' });
      const signatures = {
        none: undefined,
        malformed: 'nonsense',
        foreign: sign('whsec_other', body),
        stale: sign(secret, body, Math.floor(Date.now() / 1000) - 3600),
      };
      const signature = signatures[kind];
      const response = await deliver(app, url, { body, ...(signature === undefined ? {} : { signature }) });
      expect(response.statusCode).toBe(status);
      expect(response.json().error.code).toBe(code);
      expect(jobs(db)).toHaveLength(0);
    });

    it('refuses unknown and paused webhooks alike', async () => {
      const { id, secret, url } = await createWebhook(app);
      const body = JSON.stringify({ ref: 'main' });
      expect((await deliver(app, `/api/webhooks/incoming/${randomUUID()}`, { body, signature: sign(secret, body) })).statusCode).toBe(404);
      const malformedId = await app.inject({
        method: 'POST',
        url: '/api/webhooks/incoming/not-a-uuid',
        headers: { 'content-type': 'application/json', 'x-webhook-signature': sign(secret, body), 'x-webhook-event': 'push' },
        payload: body,
      });
      expect(malformedId.statusCode).toBe(404);
      await app.inject({ method: 'PUT', url: `/api/incoming-webhooks/${id}`, headers: ADMIN, payload: { active: false } });
      expect((await deliver(app, url, { body, signature: sign(secret, body) })).statusCode).toBe(404);
      expect(jobs(db)).toHaveLength(0);
    });

    it('refuses an unsubscribed event, a non-object payload and an oversized body', async () => {
      const { secret, url } = await createWebhook(app);
      const body = JSON.stringify({ ref: 'main' });
      expect((await deliver(app, url, { body, signature: sign(secret, body), event: 'release' })).json().error.code).toBe('EVENT_NOT_SUBSCRIBED');
      const list = JSON.stringify([1, 2]);
      expect((await deliver(app, url, { body: list, signature: sign(secret, list) })).json().error.code).toBe('INVALID_PAYLOAD');
      const huge = JSON.stringify({ pad: 'x'.repeat(MAX_DELIVERY_BYTES) });
      expect((await deliver(app, url, { body: huge, signature: sign(secret, huge) })).statusCode).toBe(413);
      expect(jobs(db)).toHaveLength(0);
    });

    it('refuses deliveries signed with a secret that was rotated away', async () => {
      const { id, secret, url } = await createWebhook(app);
      const rotated = (await app.inject({ method: 'POST', url: `/api/incoming-webhooks/${id}/rotate-secret`, headers: ADMIN })).json<{ secret: string }>().secret;
      expect(rotated).not.toBe(secret);
      const body = JSON.stringify({ ref: 'main' });
      expect((await deliver(app, url, { body, signature: sign(secret, body) })).statusCode).toBe(401);
      expect((await deliver(app, url, { body, signature: sign(rotated, body) })).statusCode).toBe(202);
    });

    it('lets the sender retry a delivery the queue could not take', async () => {
      let full = true;
      const real = durableExecutions(db);
      const service = buildService(db, {
        enqueue: (input) => {
          if (full) throw new ExecutionQueueCapacityError(1);
          return real.enqueue(input);
        },
      });
      const { secret, url } = await createWebhook(app);
      const limited = await buildApp(db, service);
      try {
        const body = JSON.stringify({ ref: 'main' });
        const signature = sign(secret, body);
        expect((await deliver(limited, url, { body, signature })).statusCode).toBe(429);
        full = false;
        expect((await deliver(limited, url, { body, signature })).statusCode).toBe(202);
      } finally {
        await limited.close();
      }
      expect(jobs(db)).toHaveLength(1);
    });

    it('tells a sender refused for a daily quota apart from one refused for a full queue', async () => {
      const refusals: Error[] = [
        new UserQuotaExceededError({ dimension: 'runs', limit: 1, used: 2, message: 'daily runs quota exceeded (2/1)' }),
        new ExecutionQueueCapacityError(1),
      ];
      const service = buildService(db, {
        enqueue: () => {
          throw refusals.shift()!;
        },
      });
      const { secret, url } = await createWebhook(app);
      const limited = await buildApp(db, service);
      try {
        const body = JSON.stringify({ ref: 'main' });
        const quota = await deliver(limited, url, { body, signature: sign(secret, body) });
        expect(quota.statusCode).toBe(429);
        expect(quota.json()).toEqual({ error: { code: 'USER_QUOTA_EXCEEDED', message: 'daily runs quota exceeded (2/1)' } });
        const full = await deliver(limited, url, { body, signature: sign(secret, body) });
        expect(full.statusCode).toBe(429);
        expect(full.json()).toEqual({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: 'execution queue is full; retry later' } });
      } finally {
        await limited.close();
      }
      expect(jobs(db)).toHaveLength(0);
    });

    it('prunes deliveries after the retention period', async () => {
      const { secret, url } = await createWebhook(app);
      const body = JSON.stringify({ ref: 'main' });
      expect((await deliver(app, url, { body, signature: sign(secret, body) })).statusCode).toBe(202);
      const service = buildService(db);
      expect(service.pruneDeliveries(new Date(Date.now() + 29 * DAY_MS))).toBe(0);
      expect(service.pruneDeliveries(new Date(Date.now() + 31 * DAY_MS))).toBe(1);
    });

    it('exempts only POSTs to the receive path from API-key authentication', async () => {
      const { id } = await createWebhook(app);
      const read = await app.inject({ method: 'GET', url: `/api/webhooks/incoming/${id}` });
      expect(read.statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/api/incoming-webhooks' })).statusCode).toBe(401);
    });

    it('leaves the JSON parser of every other route alone', async () => {
      const response = await app.inject({ method: 'POST', url: '/api/echo', headers: ADMIN, payload: { a: 1 } });
      expect(response.json()).toEqual({ isBuffer: false, body: { a: 1 } });
    });
  });
});
