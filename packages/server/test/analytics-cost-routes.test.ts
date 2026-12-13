import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgRole } from '@promptsheon/shared';
import { AuditChain } from '../src/audit/chain.js';
import { buildRepos } from '../src/repos/factory.js';
import { buildVaultRouteDeps, registerVaultRoutes } from '../src/routes/vault.js';
import { buildTestDb } from './helpers/db.js';
import { gatedRouteApp, type TestCaller } from './helpers/gated-route-app.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';

/**
 * POST /api/analytics/rollups adds a capability's daily usage to its cost
 * rollup (admins only, and only for a capability of their organization);
 * GET /api/analytics/cost reads the organization's rollups (approvers and
 * admins).
 */

let db: Database.Database;
let a: SeededTenant;
let b: SeededTenant;
let caller: TestCaller;
let app: FastifyInstance;

beforeEach(async () => {
  db = buildTestDb();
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
const ingest = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/analytics/rollups', payload });
const cost = (organizationId: string, days?: number) =>
  app.inject({ method: 'GET', url: `/api/analytics/cost?organizationId=${organizationId}${days === undefined ? '' : `&days=${days}`}` });

interface StoredRollup { capabilityId: string; inputTokens: number; outputTokens: number; costMicros: number; executions: number }

function storedRollups(): StoredRollup[] {
  return db.prepare(`SELECT capability_id AS capabilityId, input_tokens AS inputTokens, output_tokens AS outputTokens,
                            cost_micros AS costMicros, executions FROM capability_cost_rollups ORDER BY capability_id`).all() as StoredRollup[];
}

const today = () => new Date().toISOString().slice(0, 10);

describe('POST /api/analytics/rollups', () => {
  it("adds each report to the capability's rollup for today and answers 204", async () => {
    const first = await ingest({ capabilityId: a.capabilityId, input: 10, output: 20, costMicros: 300, executions: 1 });
    expect(first.statusCode).toBe(204);
    expect(first.body).toBe('');
    expect((await ingest({ capabilityId: a.capabilityId, input: 1, output: 2, costMicros: 30, executions: 2 })).statusCode).toBe(204);
    expect(storedRollups()).toEqual([{ capabilityId: a.capabilityId, inputTokens: 11, outputTokens: 22, costMicros: 330, executions: 3 }]);
    expect(db.prepare('SELECT day FROM capability_cost_rollups').get()).toEqual({ day: today() });
  });

  it('counts an omitted measure as zero', async () => {
    expect((await ingest({ capabilityId: a.capabilityId, costMicros: 5 })).statusCode).toBe(204);
    expect(storedRollups()).toEqual([{ capabilityId: a.capabilityId, inputTokens: 0, outputTokens: 0, costMicros: 5, executions: 0 }]);
  });

  it('refuses every role below admin with 403 INSUFFICIENT_ROLE and records nothing', async () => {
    for (const role of ['viewer', 'editor', 'approver'] as OrgRole[]) {
      as(role);
      const response = await ingest({ capabilityId: a.capabilityId, costMicros: 1 });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE', message: expect.any(String) } });
    }
    expect(storedRollups()).toEqual([]);
  });

  it('refuses a negative or fractional measure with 422 VALIDATION_ERROR and records nothing', async () => {
    for (const payload of [{ capabilityId: a.capabilityId, costMicros: -1 }, { capabilityId: a.capabilityId, input: 1.5 }, { costMicros: 1 }]) {
      const response = await ingest(payload);
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
    }
    expect(storedRollups()).toEqual([]);
  });

  it('answers 404 NOT_FOUND for a capability no organization has', async () => {
    const response = await ingest({ capabilityId: 'cap-nowhere', costMicros: 1 });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
    expect(storedRollups()).toEqual([]);
  });

  it("answers 404 for another organization's capability and adds nothing to its cost", async () => {
    const response = await ingest({ capabilityId: b.capabilityId, costMicros: 1_000_000 });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
    expect(storedRollups()).toEqual([]);
  });
});

describe('GET /api/analytics/cost', () => {
  it("returns the organization's rollups, and only its own, to an approver", async () => {
    await ingest({ capabilityId: a.capabilityId, costMicros: 300, executions: 3 });
    as('admin', b);
    await ingest({ capabilityId: b.capabilityId, costMicros: 900, executions: 9 });

    as('approver');
    const response = await cost(a.orgId);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([{ capabilityId: a.capabilityId, day: today(), costMicros: 300, executions: 3 }]);
  });

  it('returns an empty list when nothing was recorded', async () => {
    const response = await cost(a.orgId, 7);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it('leaves out rollups older than the requested window', async () => {
    db.prepare(`INSERT INTO capability_cost_rollups (capability_id, day, input_tokens, output_tokens, cost_micros, executions)
                VALUES (?, date('now', '-10 days'), 0, 0, 50, 1)`).run(a.capabilityId);
    expect((await cost(a.orgId, 30)).json()).toHaveLength(1);
    expect((await cost(a.orgId, 7)).json()).toEqual([]);
  });

  it('refuses a viewer and an editor with 403 INSUFFICIENT_ROLE', async () => {
    await ingest({ capabilityId: a.capabilityId, costMicros: 300 });
    for (const role of ['viewer', 'editor'] as OrgRole[]) {
      as(role);
      const response = await cost(a.orgId);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE' } });
      expect(response.body).not.toContain('300');
    }
  });

  it("hides another organization's cost behind 404, even from an admin", async () => {
    as('admin', b);
    await ingest({ capabilityId: b.capabilityId, costMicros: 900 });
    as('admin');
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
