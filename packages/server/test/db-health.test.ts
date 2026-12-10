import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../src/db/index.js';
import { HealthService } from '../src/application/health-service.js';
import { SqliteHealthProbe } from '../src/infrastructure/sqlite-health-probe.js';
import { registerHealthRoutes } from '../src/routes/health.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';

describe('database health probe', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = new Database(':memory:');
    await runMigrations(db);
  });

  afterEach(() => db.close());

  it('never scans the database; runMigrations does that once at boot', () => {
    const prepare = vi.spyOn(db, 'prepare');
    const pragma = vi.spyOn(db, 'pragma');

    const probe = new SqliteHealthProbe(db);
    for (let probeCall = 0; probeCall < 3; probeCall += 1) expect(probe.quickCheck()).toBe(true);

    const statements = [...prepare.mock.calls, ...pragma.mock.calls].map(([sql]) => String(sql).toLowerCase());
    expect(statements.some((sql) => sql.includes('quick_check') || sql.includes('integrity_check'))).toBe(false);
  });

  it('reports the schema version', async () => {
    const { schemaVersion } = await runMigrations(db);

    expect(new SqliteHealthProbe(db).schemaVersion()).toBe(schemaVersion);
  });

  it('is not ready once the schema differs from the one it started with', () => {
    const probe = new SqliteHealthProbe(db);

    db.prepare("INSERT INTO _migrations (version, name, applied_at) VALUES (9999, '9999_future.up.sql', 'now')").run();

    expect(probe.quickCheck()).toBe(false);
  });

  it('is not ready on a database without migrations', () => {
    const empty = new Database(':memory:');

    expect(new SqliteHealthProbe(empty, 1).quickCheck()).toBe(false);
    empty.close();
  });
});

describe('GET /api/health', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = new Database(':memory:');
    await runMigrations(db);
    app = Fastify({ logger: false });
    const gateway = new Gateway({
      cache: new ResponseCache(),
      fallback: new FallbackChain(['simulated']),
      rateLimiter: new RateLimiter({ capacity: 10, refillPerSecond: 1 }),
      router: {} as never,
    });
    registerHealthRoutes(app, new HealthService(new SqliteHealthProbe(db)), gateway);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('reports liveness without gateway internals', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });

    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json<Record<string, unknown>>()).sort()).toEqual(['db', 'status', 'timestamp']);
  });
});
