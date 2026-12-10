import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerScheduleRoutes } from '../src/routes/schedule.js';
import { ScheduleService } from '../src/application/schedule-service.js';
import { ScheduleRepo } from '../src/repos/schedule.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedRelease, seedTenant, type SeededTenant } from './tenancy-fixtures.js';

describe('schedules across organizations', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let caller: OrgContext | undefined;
  let a: SeededTenant;
  let b: SeededTenant;
  let releaseA: string;
  const asA = testOrgContext('org-a', 'admin', 'user-a');
  const asB = testOrgContext('org-b', 'admin', 'user-b');

  beforeEach(async () => {
    db = buildTestDb();
    a = seedTenant(db, 'a');
    b = seedTenant(db, 'b');
    releaseA = seedRelease(db, a);
    const repo = new ScheduleRepo(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerScheduleRoutes(app, new ScheduleService(repo), repo);
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
    db.close();
  });

  async function createAsA(): Promise<string> {
    caller = asA;
    const response = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      payload: { workspaceId: a.workspaceId, releaseId: releaseA, kind: 'eval', cron: '0 * * * *' },
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { id: string }).id;
  }

  it('lists only the caller organization\'s schedules', async () => {
    await createAsA();
    caller = asB;
    expect((await app.inject({ method: 'GET', url: '/api/schedules' })).json()).toEqual({ items: [], total: 0 });
    caller = asA;
    expect((await app.inject({ method: 'GET', url: '/api/schedules' })).json()).toMatchObject({ total: 1 });
  });

  it('does not let another organization read, change or delete a schedule', async () => {
    const id = await createAsA();
    caller = asB;
    expect((await app.inject({ method: 'GET', url: `/api/schedules/${id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${id}`, payload: { enabled: false } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/schedules/${id}` })).statusCode).toBe(404);
    caller = asA;
    const schedule = (await app.inject({ method: 'GET', url: `/api/schedules/${id}` })).json() as { enabled: boolean };
    expect(schedule.enabled).toBe(true);
  });

  it('refuses a schedule on another organization\'s workspace or release', async () => {
    caller = asB;
    const foreignWorkspace = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      payload: { workspaceId: a.workspaceId, releaseId: releaseA, kind: 'eval', cron: '0 * * * *' },
    });
    expect(foreignWorkspace.statusCode).toBe(404);
    const mixed = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      payload: { workspaceId: b.workspaceId, releaseId: releaseA, kind: 'eval', cron: '0 * * * *' },
    });
    expect(mixed.statusCode).toBe(404);
    expect((db.prepare('SELECT COUNT(*) AS n FROM schedules').get() as { n: number }).n).toBe(0);
  });

  it('lets the owning organization update a schedule and the scheduler advance it', async () => {
    const id = await createAsA();
    const updated = await app.inject({ method: 'PUT', url: `/api/schedules/${id}`, payload: { enabled: false } });
    expect(updated.statusCode).toBe(200);
    const advanced = new ScheduleRepo(db).advance(id, new Date('2026-01-01T00:00:00Z'));
    expect(advanced?.firedCount).toBe(1);
  });

  it('refuses a request without an organization', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/schedules' })).statusCode).toBe(401);
  });
});
