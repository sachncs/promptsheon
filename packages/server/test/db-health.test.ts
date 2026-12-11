import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../src/db/index.js';
import { HealthService } from '../src/application/health-service.js';
import { SqliteHealthProbe } from '../src/infrastructure/sqlite-health-probe.js';
import { registerHealthRoutes } from '../src/routes/health.js';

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
    registerHealthRoutes(app, new HealthService(new SqliteHealthProbe(db)));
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

describe('GET /api/admin/schema', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = new Database(':memory:');
    await runMigrations(db);
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      const role = request.headers['x-test-role'];
      if (role === 'admin' || role === 'editor') request.orgContext = { userId: 'u1', orgId: 'org-1', role };
    });
    registerHealthRoutes(app, new HealthService(new SqliteHealthProbe(db)));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('tells an admin the database schema version and whether it is the one served', async () => {
    const { schemaVersion } = await runMigrations(db);
    const current = await app.inject({ method: 'GET', url: '/api/admin/schema', headers: { 'x-test-role': 'admin' } });
    expect(current.json()).toEqual({ schemaVersion, servedSchemaVersion: schemaVersion, current: true });

    db.prepare("INSERT INTO _migrations (version, name, applied_at) VALUES (9999, '9999_future.up.sql', 'now')").run();
    const changed = await app.inject({ method: 'GET', url: '/api/admin/schema', headers: { 'x-test-role': 'admin' } });
    expect(changed.json()).toEqual({ schemaVersion: 9999, servedSchemaVersion: schemaVersion, current: false });
  });

  it('is not served to other roles or anonymous callers', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/schema', headers: { 'x-test-role': 'editor' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/admin/schema' })).statusCode).toBe(401);
  });
});
