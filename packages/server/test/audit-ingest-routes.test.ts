import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerAuditRoutes } from '../src/routes/audit.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { AuditReplicationService } from '../src/application/audit-replication-service.js';
import { AuditChain } from '../src/audit/chain.js';
import type { AuditReplicationFrame } from '../src/application/audit-replication-service.js';
import { buildTestDb } from './helpers/db.js';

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

describe('audit replication ingest route', () => {
  let replica: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    replica = buildTestDb();
    seedUser(replica);
    const chain = new AuditChain(replica);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    registerAuditRoutes(app, { auditChain: chain, replication: new AuditReplicationService(chain) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    replica.close();
  });

  function ingest(frame: AuditReplicationFrame) {
    return app.inject({ method: 'POST', url: '/api/audit/ingest', payload: frame });
  }

  it('accepts a frame from the primary chain', async () => {
    const [frame] = primaryFrames(1);
    const res = await ingest(frame!);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, duplicate: false });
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
});
