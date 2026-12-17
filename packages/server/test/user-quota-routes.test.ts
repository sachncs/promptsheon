import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { perRunCap, UserQuotaRepo } from '../src/repos/user-quota.js';
import { registerUserQuotaRoutes } from '../src/routes/user-quotas.js';

const directory = dirname(fileURLToPath(import.meta.url));
const migrations = join(directory, '..', '..', 'shared', 'db', 'migrations');

function openDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, readdirSync(migrations).filter((file) => file.endsWith('.up.sql')).map((file) => ({ version: Number(file.slice(0, 3)), name: file, up: readFileSync(join(migrations, file), 'utf8') })).sort((a, b) => a.version - b.version));
  return db;
}

describe('user quota routes', () => {
  let app: FastifyInstance;
  let db: Database.Database;

  beforeEach(async () => {
    db = openDb();
    app = Fastify();
    app.addHook('onRequest', async (request) => {
      const orgId = request.headers['x-test-org'];
      const role = request.headers['x-test-role'];
      if (typeof orgId === 'string') request.orgContext = { userId: 'admin', orgId, role: role === 'editor' || role === 'approver' || role === 'viewer' ? role : 'admin' };
    });
    registerUserQuotaRoutes(app, { quotaRepo: new UserQuotaRepo(db) });
    await app.ready();
  });

  afterEach(async () => { await app.close(); db.close(); });

  it('creates, lists, updates, and deletes a quota without crossing org scope', async () => {
    const created = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'POST', url: '/api/admin/user-quotas', payload: { organizationId: 'org-a', userId: 'user-a', label: 'Daily research', dailyRuns: 5 } });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;

    const listed = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'GET', url: '/api/admin/user-quotas?organizationId=org-a' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items[0]).toMatchObject({ userId: 'user-a', dailyRuns: 5, enabled: true });

    const updated = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'PATCH', url: `/api/admin/user-quotas/${id}`, payload: { enabled: false } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().enabled).toBe(false);

    const crossed = await app.inject({ method: 'GET', url: '/api/admin/user-quotas?organizationId=org-a', headers: { 'x-test-org': 'org-b' } });
    expect(crossed.statusCode).toBe(404);

    const removed = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'DELETE', url: `/api/admin/user-quotas/${id}` });
    expect(removed.statusCode).toBe(204);
  });

  it('gives a policy the default per-run cap of 25 percent, lets an admin set it from 1 to 100, and reports what in-flight jobs hold', async () => {
    const headers = { 'x-test-org': 'org-a' };
    const created = await app.inject({ headers, method: 'POST', url: '/api/admin/user-quotas', payload: { organizationId: 'org-a', userId: 'user-a', label: 'Cap', dailyTokens: 1000 } });
    expect(created.json()).toMatchObject({ runCapPercent: 25, reserved: { jobs: 0, tokens: 0, costMicros: 0 } });
    const id = (created.json() as { id: string }).id;

    for (const runCapPercent of [0, 101, 12.5]) {
      const refused = await app.inject({ headers, method: 'PATCH', url: `/api/admin/user-quotas/${id}`, payload: { runCapPercent } });
      expect(refused.statusCode, String(runCapPercent)).toBe(422);
    }
    const updated = await app.inject({ headers, method: 'PATCH', url: `/api/admin/user-quotas/${id}`, payload: { runCapPercent: 100 } });
    expect(updated.json()).toMatchObject({ runCapPercent: 100, dailyTokens: 1000 });

    // A queued job of the person holds part of the day; one that has ended no longer counts.
    const now = new Date().toISOString();
    db.pragma('foreign_keys = OFF');
    const job = db.prepare(`INSERT INTO execution_jobs (id, organization_id, actor_id, workspace_id, agent_hash, input_hash, input_json, idempotency_key, state, created_at, available_at)
      VALUES (?, 'org-a', 'user-a', 'ws', 'h', 'ih', '{}', ?, ?, ?, ?)`);
    job.run('job-queued', 'k1', 'queued', now, now);
    job.run('job-ended', 'k2', 'completed', now, now);
    const quotas = new UserQuotaRepo(db);
    quotas.reserveForJob({ organizationId: 'org-a', userId: 'user-a', executionJobId: 'job-queued', tokens: null, costMicros: null });
    db.prepare(`INSERT INTO user_quota_reservations (id, organization_id, user_id, execution_job_id, usage_day, reserved_tokens, reserved_cost_micros, created_at)
      SELECT 'stale', organization_id, user_id, 'job-ended', usage_day, 500, 0, created_at FROM user_quota_reservations WHERE execution_job_id = 'job-queued'`).run();
    const listed = await app.inject({ headers, method: 'GET', url: '/api/admin/user-quotas?organizationId=org-a' });
    expect(listed.json().items[0]).toMatchObject({ runCapPercent: 100, reserved: { jobs: 1, tokens: 1000, costMicros: 0 } });
  });

  it('caps each hold at its percent of the limit, rounded down but at least one unit, and never above what is left', () => {
    expect(perRunCap(1000, 25)).toBe(250);
    expect(perRunCap(999, 25)).toBe(249);
    expect(perRunCap(3, 25)).toBe(1);
    expect(perRunCap(1000, 100)).toBe(1000);
  });

  it('rejects duplicate policies for the same user', async () => {
    const payload = { organizationId: 'org-a', userId: 'user-a', label: 'First', dailyRuns: 1 };
    expect((await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'POST', url: '/api/admin/user-quotas', payload })).statusCode).toBe(201);
    const duplicate = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'POST', url: '/api/admin/user-quotas', payload: { ...payload, label: 'Second' } });
    expect(duplicate.statusCode).toBe(409);
  });

  it('refuses a request that carries no organization', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/user-quotas?organizationId=org-a' });
    expect(res.statusCode).toBe(401);
  });

  it.each(['editor', 'approver', 'viewer'])('refuses the %s role every quota route, so no member can lift their own cap', async (role) => {
    const created = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'POST', url: '/api/admin/user-quotas', payload: { organizationId: 'org-a', userId: 'user-a', label: 'Cap', dailyRuns: 2 } });
    const id = (created.json() as { id: string }).id;
    const member = { 'x-test-org': 'org-a', 'x-test-role': role };
    const attempts = await Promise.all([
      app.inject({ headers: member, method: 'GET', url: '/api/admin/user-quotas?organizationId=org-a' }),
      app.inject({ headers: member, method: 'POST', url: '/api/admin/user-quotas', payload: { organizationId: 'org-a', userId: 'user-b', label: 'Mine', dailyRuns: 1 } }),
      app.inject({ headers: member, method: 'PATCH', url: `/api/admin/user-quotas/${id}`, payload: { enabled: false } }),
      app.inject({ headers: member, method: 'DELETE', url: `/api/admin/user-quotas/${id}` }),
    ]);
    expect(attempts.map((response) => response.statusCode)).toEqual([403, 403, 403, 403]);
    const listed = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'GET', url: '/api/admin/user-quotas?organizationId=org-a' });
    expect(listed.json().items).toEqual([expect.objectContaining({ id, userId: 'user-a', dailyRuns: 2, enabled: true })]);
  });

  it("refuses to change or delete another organization's quota", async () => {
    const created = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'POST', url: '/api/admin/user-quotas', payload: { organizationId: 'org-a', userId: 'user-a', label: 'Kept', dailyRuns: 3 } });
    const id = (created.json() as { id: string }).id;
    const other = { 'x-test-org': 'org-b' };
    expect((await app.inject({ headers: other, method: 'PATCH', url: `/api/admin/user-quotas/${id}`, payload: { dailyRuns: 99 } })).statusCode).toBe(404);
    expect((await app.inject({ headers: other, method: 'DELETE', url: `/api/admin/user-quotas/${id}` })).statusCode).toBe(404);
    const listed = await app.inject({ headers: { 'x-test-org': 'org-a' }, method: 'GET', url: '/api/admin/user-quotas?organizationId=org-a' });
    expect(listed.json().items[0]).toMatchObject({ id, dailyRuns: 3 });
  });
});
