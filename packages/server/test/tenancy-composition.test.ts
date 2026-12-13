import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerRoutes, type AppDeps } from '../src/routes/index.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { buildRepos } from '../src/repos/factory.js';
import { AuditChain } from '../src/audit/chain.js';
import { SseHub } from '../src/sse/hub.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedRelease, seedTenant, seedWorkspace, type SeededTenant } from './tenancy-fixtures.js';

/**
 * Stand-in for collaborators these tests never reach: any property read or
 * call yields another stand-in, so route registration can run without them.
 */
function unused(): never {
  const target = function stub() { /* never invoked by the routes under test */ };
  const proxy: unknown = new Proxy(target, {
    get: (_target, property) => (property === 'then' ? undefined : proxy),
    apply: () => proxy,
    construct: () => proxy as object,
  });
  return proxy as never;
}

/** Optional settings the composition reads as plain values rather than collaborators. */
const UNSET_SETTINGS = new Set<string>(['auditReplicaIngestToken', 'metricsToken']);

/**
 * Registers every route through the real composition (`registerRoutes`) over
 * real repositories, so a tenant-scoped route that the composition wires
 * without its organization collaborators fails here, not in production.
 */
describe('tenant-scoped routes through the route composition', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let hub: SseHub;
  let caller: OrgContext | undefined;
  let a: SeededTenant;
  let manifestHash: string;

  beforeEach(async () => {
    db = buildTestDb();
    a = seedTenant(db, 'a');
    seedTenant(db, 'b');
    const repos = buildRepos(db);
    manifestHash = storeManifest(repos.manifest, buildLeafManifest({ metadata: { capabilityId: a.capabilityId } }), a.orgId, { createdBy: 'maker' });
    hub = new SseHub();
    const real: Partial<AppDeps> = {
      nodeEnvironment: 'test',
      authEnabled: true,
      db,
      evalRouteConfig: { allowedHosts: [], allowPrivateNetworks: false },
      scheduleRepo: repos.schedule,
      manifestRepo: repos.manifest,
      releaseRepo: repos.release,
      membershipRepo: repos.membership,
      sseHub: hub,
      auditChain: new AuditChain(db, false),
      getActiveGoals: () => [{ manifestHash, bestScore: 0.9, iterations: 2, lastUpdated: '2026-01-01T00:00:00Z' }],
      e2eSessionEnabled: false,
      allowUnpricedModels: false,
    };
    const deps = new Proxy(real, {
      get: (target, property: string) => {
        if (property in target) return target[property as keyof AppDeps];
        // Optional settings read as unset, as on a server that does not configure them.
        return UNSET_SETTINGS.has(property) ? undefined : unused();
      },
    }) as AppDeps;

    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    await registerRoutes(app, deps);
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    hub.destroy();
    await app.close();
    db.close();
  });

  it('serves schedules to the owning organization and hides them from another', async () => {
    caller = testOrgContext(a.orgId, 'admin', a.userId);
    const created = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      payload: { workspaceId: a.workspaceId, releaseId: seedRelease(db, a), kind: 'eval', cron: '0 * * * *' },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    expect((await app.inject({ method: 'GET', url: '/api/schedules' })).json()).toMatchObject({ total: 1 });
    expect((await app.inject({ method: 'GET', url: `/api/schedules/${id}` })).statusCode).toBe(200);

    caller = testOrgContext('org-b', 'admin', 'user-b');
    expect((await app.inject({ method: 'GET', url: '/api/schedules' })).json()).toMatchObject({ total: 0 });
    expect((await app.inject({ method: 'GET', url: `/api/schedules/${id}` })).statusCode).toBe(404);
  });

  it('narrows schedules and releases to one workspace of the organization on request', async () => {
    const second = seedWorkspace(db, a.orgId, 'a2');
    const releaseFirst = seedRelease(db, a);
    const releaseSecond = seedRelease(db, second);
    caller = testOrgContext(a.orgId, 'admin', a.userId);
    for (const [workspaceId, releaseId] of [[a.workspaceId, releaseFirst], [second.workspaceId, releaseSecond]] as const) {
      const created = await app.inject({ method: 'POST', url: '/api/schedules', payload: { workspaceId, releaseId, kind: 'eval', cron: '0 * * * *' } });
      expect(created.statusCode).toBe(201);
    }

    const all = await app.inject({ method: 'GET', url: '/api/schedules' });
    expect(all.json()).toMatchObject({ total: 2 });
    const scoped = await app.inject({ method: 'GET', url: `/api/schedules?workspaceId=${second.workspaceId}` });
    expect(scoped.json()).toEqual({ total: 1, items: [expect.objectContaining({ workspaceId: second.workspaceId, releaseId: releaseSecond })] });

    expect((await app.inject({ method: 'GET', url: '/api/releases' })).json()).toMatchObject({ total: 2 });
    const releases = await app.inject({ method: 'GET', url: `/api/releases?workspaceId=${second.workspaceId}` });
    expect(releases.json()).toEqual({ total: 1, items: [expect.objectContaining({ id: releaseSecond })] });

    // Another organization's workspace id narrows to nothing rather than reaching across.
    caller = testOrgContext('org-b', 'admin', 'user-b');
    expect((await app.inject({ method: 'GET', url: `/api/schedules?workspaceId=${second.workspaceId}` })).json()).toEqual({ total: 0, items: [] });
    expect((await app.inject({ method: 'GET', url: `/api/releases?workspaceId=${second.workspaceId}` })).json()).toEqual({ total: 0, items: [] });
    expect((await app.inject({ method: 'GET', url: '/api/schedules?workspaceId=not-a-uuid' })).statusCode).toBe(422);
  });

  it('records manifest votes for the owning organization and hides the manifest from another', async () => {
    caller = testOrgContext(a.orgId, 'editor', a.userId);
    const voted = await app.inject({ method: 'POST', url: `/api/manifests/${manifestHash}/approve`, payload: {} });
    expect(voted.statusCode).toBe(200);
    expect(voted.json()).toMatchObject({ distinctApprovers: 1 });

    caller = testOrgContext('org-b', 'admin', 'user-b');
    expect((await app.inject({ method: 'GET', url: `/api/manifests/${manifestHash}/approvals` })).statusCode).toBe(404);
  });

  it('lists goal runs to the organization that owns the manifest only', async () => {
    caller = testOrgContext(a.orgId, 'viewer', a.userId);
    expect((await app.inject({ method: 'GET', url: '/api/goals' })).json()).toEqual({
      goals: [expect.objectContaining({ manifestHash })],
    });

    caller = testOrgContext('org-b', 'admin', 'user-b');
    expect((await app.inject({ method: 'GET', url: '/api/goals' })).json()).toEqual({ goals: [] });
  });
});
