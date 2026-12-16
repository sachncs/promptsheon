import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgRole } from '@promptsheon/shared';
import { AuditChain } from '../src/audit/chain.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildRepos } from '../src/repos/factory.js';
import { buildVaultRouteDeps, registerVaultRoutes } from '../src/routes/vault.js';
import { buildTestDb } from './helpers/db.js';
import { gatedRouteApp, type TestCaller } from './helpers/gated-route-app.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';

/**
 * GET /api/analytics/cost reads the organization's daily spend per capability
 * (approvers and admins). Every model call the server books in the cost
 * ledger is rolled up into it, so the page reports the same spend the spend
 * alerts and caps count. There is no way to add spend by hand.
 */

let db: Database.Database;
let ledger: SqliteCostLedger;
let a: SeededTenant;
let b: SeededTenant;
let caller: TestCaller;
let app: FastifyInstance;

beforeEach(async () => {
  db = buildTestDb();
  ledger = new SqliteCostLedger(db);
  a = seedTenant(db, 'cost-a');
  b = seedTenant(db, 'cost-b');
  caller = { orgId: a.orgId, role: 'admin', userId: a.userId };
  const repos = buildRepos(db);
  app = await gatedRouteApp(() => caller, (instance) => registerVaultRoutes(
    instance,
    buildVaultRouteDeps(repos, new AuditChain(db), () => undefined, '/nonexistent/promptsheon-exports'),
  ));
});

afterEach(async () => {
  await app.close();
  db.close();
});

const as = (role: OrgRole, org: SeededTenant = a) => { caller = { orgId: org.orgId, role, userId: org.userId }; };
const cost = (organizationId: string, days?: number) =>
  app.inject({ method: 'GET', url: `/api/analytics/cost?organizationId=${organizationId}${days === undefined ? '' : `&days=${days}`}` });

const today = () => new Date().toISOString().slice(0, 10);

describe('GET /api/analytics/cost', () => {
  it("reports the spend booked for the organization's model calls, per capability and day, and only its own", async () => {
    ledger.record(a.orgId, a.capabilityId, 0.0123);
    ledger.record(a.orgId, a.capabilityId, 0.0002, undefined, 'estimated');
    ledger.record(a.orgId, 'intent-planner', 0.004);
    ledger.record(b.orgId, b.capabilityId, 9);

    as('approver');
    const response = await cost(a.orgId);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      { capabilityId: a.capabilityId, capabilityName: 'cost-a', day: today(), costMicros: 12_500, calls: 2 },
      { capabilityId: 'intent-planner', capabilityName: null, day: today(), costMicros: 4_000, calls: 1 },
    ]);
  });

  it("does not name another organization's capability that shares an id with the billed label", async () => {
    ledger.record(a.orgId, b.capabilityId, 0.001);
    expect((await cost(a.orgId)).json()).toEqual([
      { capabilityId: b.capabilityId, capabilityName: null, day: today(), costMicros: 1_000, calls: 1 },
    ]);
  });

  it('returns an empty list when nothing was spent', async () => {
    const response = await cost(a.orgId, 7);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it('leaves out days older than the requested window', async () => {
    db.prepare(`INSERT INTO capability_cost_rollups (org_id, capability_id, day, cost_usd, calls)
                VALUES (?, ?, date('now', '-10 days'), 0.00005, 1)`).run(a.orgId, a.capabilityId);
    expect((await cost(a.orgId, 30)).json()).toHaveLength(1);
    expect((await cost(a.orgId, 7)).json()).toEqual([]);
  });

  it('refuses a viewer and an editor with 403 INSUFFICIENT_ROLE', async () => {
    ledger.record(a.orgId, a.capabilityId, 0.0003);
    for (const role of ['viewer', 'editor'] as OrgRole[]) {
      as(role);
      const response = await cost(a.orgId);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE' } });
      expect(response.body).not.toContain('300');
    }
  });

  it("hides another organization's cost behind 404, even from an admin", async () => {
    ledger.record(b.orgId, b.capabilityId, 0.0009);
    const response = await cost(b.orgId);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
  });

  it('refuses a missing organization or an out-of-range window with 422 VALIDATION_ERROR', async () => {
    for (const url of ['/api/analytics/cost', `/api/analytics/cost?organizationId=${a.orgId}&days=0`, `/api/analytics/cost?organizationId=${a.orgId}&days=366`]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
    }
  });
});

describe('POST /api/analytics/rollups', () => {
  it('is gone: spend reaches the rollups only by being booked', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/analytics/rollups', payload: { capabilityId: a.capabilityId, costMicros: 1 } });
    expect(response.statusCode).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM capability_cost_rollups').get()).toEqual({ n: 0 });
  });
});
