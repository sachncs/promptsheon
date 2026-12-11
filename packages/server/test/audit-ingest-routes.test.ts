import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerAuditRoutes } from '../src/routes/audit.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { AuditReplicationService } from '../src/application/audit-replication-service.js';
import { AuditChain } from '../src/audit/chain.js';
import type { AuditReplicationFrame } from '../src/application/audit-replication-service.js';
import { buildTestDb } from './helpers/db.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { ApiKeyRepo } from '../src/repos/api-key.js';
import type { AppConfig } from '@promptsheon/shared';

function seedUser(db: Database.Database): void {
  db.prepare(
    `INSERT INTO users (id, email, name, role, created_at, updated_at)
     VALUES ('u1', 'u1@example.com', 'User 1', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run();
}

/** Appends `count` entries to a fresh primary and returns the frames a replicator would ship. */
function primaryFrames(count: number): AuditReplicationFrame[] {
  const primary = buildTestDb();
  seedUser(primary);
  const chain = new AuditChain(primary);
  const frames: AuditReplicationFrame[] = [];
  for (let i = 1; i <= count; i += 1) {
    const entry = chain.append({
      userId: 'u1', action: `action-${i}`, resource: 'r', details: '{}', resourceKind: 'r', resourceId: String(i),
    });
    frames.push({
      rowid: i,
      previousHash: entry.previousHash,
      entry: {
        id: entry.id,
        userId: entry.userId,
        action: entry.action,
        resource: entry.resource,
        details: entry.details,
        timestamp: entry.timestampStr,
        entryHash: entry.entryHash,
        resourceKind: entry.resourceKind,
        resourceId: entry.resourceId,
      },
    });
  }
  primary.close();
  return frames;
}

const TOKEN = 'replica-ingest-token-0123456789abcdef';

async function buildApp(chain: AuditChain, replicaIngestToken?: string): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerErrorHandler(app);
  registerAuditRoutes(app, {
    auditChain: chain,
    replication: new AuditReplicationService(chain),
    ...(replicaIngestToken === undefined ? {} : { replicaIngestToken }),
  });
  await app.ready();
  return app;
}

describe('audit replication routes on a server that is not a replica', () => {
  it('does not expose ingest or replication state', async () => {
    const replica = buildTestDb();
    seedUser(replica);
    const app = await buildApp(new AuditChain(replica));
    const [frame] = primaryFrames(1);

    const ingest = await app.inject({
      method: 'POST', url: '/api/audit/ingest', payload: frame!, headers: { authorization: `Bearer ${TOKEN}` },
    });
    const state = await app.inject({
      method: 'GET', url: '/api/audit/replication-state', headers: { authorization: `Bearer ${TOKEN}` },
    });

    expect(ingest.statusCode).toBe(404);
    expect(state.statusCode).toBe(404);
    expect(replica.prepare('SELECT COUNT(*) AS n FROM audit_entries').get()).toEqual({ n: 0 });
    await app.close();
    replica.close();
  });
});

describe('audit replication routes on a replica', () => {
  let replica: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    replica = buildTestDb();
    seedUser(replica);
    app = await buildApp(new AuditChain(replica), TOKEN);
  });

  afterEach(async () => {
    await app.close();
    replica.close();
  });

  /** `null` sends no Authorization header. */
  function ingest(frame: AuditReplicationFrame, authorization: string | null = `Bearer ${TOKEN}`) {
    return app.inject({
      method: 'POST',
      url: '/api/audit/ingest',
      payload: frame,
      headers: authorization === null ? {} : { authorization },
    });
  }

  it('accepts a frame from the primary chain', async () => {
    const [frame] = primaryFrames(1);
    const res = await ingest(frame!);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, duplicate: false });
  });

  it.each([
    ['no authorization header', null],
    ['a wrong replication token', `Bearer ${TOKEN.slice(0, -1)}x`],
    ['an ordinary API key', 'Bearer psk_live_ordinary_org_key'],
    ['the token without the Bearer scheme', TOKEN],
  ])('rejects %s with 401', async (_label, authorization) => {
    const [frame] = primaryFrames(1);
    const res = await ingest(frame!, authorization);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
    expect(replica.prepare('SELECT COUNT(*) AS n FROM audit_entries').get()).toEqual({ n: 0 });
  });

  it('rejects a forged frame with 422', async () => {
    const [frame] = primaryFrames(1);
    const res = await ingest({ ...frame!, entry: { ...frame!.entry, action: 'forged' } });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: { code: 'HASH_MISMATCH', message: expect.any(String) } });
  });

  it('rejects a frame that skips ahead of the replica head with 409', async () => {
    const [, second] = primaryFrames(2);
    const res = await ingest(second!);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'CHAIN_MISMATCH', message: expect.any(String) } });
  });

  it('reports replication state only to the replication token', async () => {
    const [frame] = primaryFrames(1);
    await ingest(frame!);

    const denied = await app.inject({ method: 'GET', url: '/api/audit/replication-state' });
    const allowed = await app.inject({
      method: 'GET', url: '/api/audit/replication-state', headers: { authorization: `Bearer ${TOKEN}` },
    });

    expect(denied.statusCode).toBe(401);
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ lastRowid: 1, lastHash: frame!.entry.entryHash });
  });
});

describe('audit replication behind the auth middleware', () => {
  const config = (ingestToken?: string): AppConfig => ({
    server: { port: 8080, host: '127.0.0.1', dbPath: ':memory:', casPath: '.cas', frontendPath: '', corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false },
    llm: { defaultProvider: 'anthropic', defaultModel: 'm', apiKeyEnvVar: 'ANTHROPIC_API_KEY', maxRetries: 1, timeoutMs: 1000 },
    auth: { enabled: true, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
    auditReplica: ingestToken === undefined ? { enabled: false } : { enabled: true, ingestToken },
  });

  async function serve(replica: Database.Database, ingestToken?: string): Promise<FastifyInstance> {
    const chain = new AuditChain(replica);
    const app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('onRequest', authMiddleware(config(ingestToken), new ApiKeyRepo(replica)));
    registerAuditRoutes(app, {
      auditChain: chain,
      replication: new AuditReplicationService(chain),
      ...(ingestToken === undefined ? {} : { replicaIngestToken: ingestToken }),
    });
    await app.ready();
    return app;
  }

  it("lets the primary's replicator through with the ingest token, which is not an API key", async () => {
    const replica = buildTestDb();
    seedUser(replica);
    const app = await serve(replica, TOKEN);
    const [frame] = primaryFrames(1);

    const ingest = await app.inject({ method: 'POST', url: '/api/audit/ingest', payload: frame!, headers: { authorization: `Bearer ${TOKEN}` } });
    const forged = await app.inject({ method: 'GET', url: '/api/audit/replication-state', headers: { authorization: 'Bearer not-the-token' } });

    expect(ingest.statusCode).toBeLessThan(300);
    expect(forged.statusCode).toBe(401);
    expect(replica.prepare('SELECT COUNT(*) AS n FROM audit_entries').get()).toEqual({ n: 1 });
    await app.close();
    replica.close();
  });

  it('keeps the replication paths behind API-key auth on a server that is not a replica', async () => {
    const replica = buildTestDb();
    const app = await serve(replica);
    const state = await app.inject({ method: 'GET', url: '/api/audit/replication-state', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(state.statusCode).toBe(401);
    await app.close();
    replica.close();
  });
});
