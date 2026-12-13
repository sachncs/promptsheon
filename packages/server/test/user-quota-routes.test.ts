import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserQuotaRepo } from '../src/repos/user-quota.js';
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
