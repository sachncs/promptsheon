import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerIncidentRoutes } from '../src/routes/incident.js';
import { IncidentRepo } from '../src/repos/incident.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';

function seedSuite(db: Database.Database, tenant: SeededTenant): string {
  const id = `suite-${tenant.orgId}`;
  db.prepare('INSERT INTO eval_suites (id, capability_id, name, created_by) VALUES (?, ?, ?, ?)')
    .run(id, tenant.capabilityId, 'regressions', tenant.userId);
  return id;
}

describe('incident proposals across organizations', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let caller: OrgContext | undefined;
  let suiteA: string;
  const asA = testOrgContext('org-a', 'admin', 'user-a');
  const asB = testOrgContext('org-b', 'admin', 'user-b');

  beforeEach(async () => {
    db = buildTestDb();
    suiteA = seedSuite(db, seedTenant(db, 'a'));
    seedSuite(db, seedTenant(db, 'b'));
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerIncidentRoutes(app, { incidentRepo: new IncidentRepo(db) });
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
    db.close();
  });

  function propose(suiteId: string) {
    return app.inject({
      method: 'POST',
      url: '/api/incidents/propose',
      payload: { suiteId, caseId: 'case-1', inputText: 'in', expectedText: 'out' },
    });
  }

  it('records the proposer as the authenticated member', async () => {
    caller = asA;
    const response = await propose(suiteA);
    expect(response.statusCode).toBe(201);
    expect((response.json() as { proposedBy: string }).proposedBy).toBe('user-a');
  });

  it('does not list another organization\'s proposals', async () => {
    caller = asA;
    await propose(suiteA);
    caller = asB;
    expect((await app.inject({ method: 'GET', url: '/api/incidents' })).json()).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/api/incidents?suiteId=${suiteA}` })).json()).toEqual([]);
  });

  it('does not let another organization propose into or decide on its suite', async () => {
    caller = asA;
    const id = ((await propose(suiteA)).json() as { id: string }).id;
    caller = asB;
    expect((await propose(suiteA)).statusCode).toBe(404);
    const decided = await app.inject({ method: 'POST', url: `/api/incidents/${id}/decide`, payload: { decision: 'accept' } });
    expect(decided.statusCode).toBe(404);
    caller = asA;
    const [proposal] = (await app.inject({ method: 'GET', url: '/api/incidents' })).json() as Array<{ status: string }>;
    expect(proposal?.status).toBe('open');
  });

  it('records the reviewer as the authenticated member', async () => {
    caller = asA;
    const id = ((await propose(suiteA)).json() as { id: string }).id;
    const decided = await app.inject({ method: 'POST', url: `/api/incidents/${id}/decide`, payload: { decision: 'reject' } });
    expect(decided.json()).toMatchObject({ status: 'rejected', reviewedBy: 'user-a' });
  });

  it('refuses a request without an organization', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/incidents' })).statusCode).toBe(401);
  });
});
