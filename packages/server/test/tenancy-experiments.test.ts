import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerExperimentRoutes } from '../src/routes/experiment.js';
import { ExperimentRepo } from '../src/repos/experiment.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedRelease, seedTenant } from './tenancy-fixtures.js';

describe('experiments across organizations', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let repo: ExperimentRepo;
  let caller: OrgContext | undefined;
  let releaseA: string;
  const asA = testOrgContext('org-a', 'admin', 'user-a');
  const asB = testOrgContext('org-b', 'admin', 'user-b');

  beforeEach(async () => {
    db = buildTestDb();
    releaseA = seedRelease(db, seedTenant(db, 'a'));
    seedTenant(db, 'b');
    repo = new ExperimentRepo(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerExperimentRoutes(app, { experimentRepo: repo });
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
    db.close();
  });

  it('does not let another organization read a release\'s experiments or summary', async () => {
    const variant = repo.createVariant({ releaseId: releaseA, label: 'control', config: '{}', weight: 0.5 });
    repo.recordAssignment({ experimentId: variant.id, caseId: 'c1', variantId: variant.id, outcome: 'pass' });
    caller = asB;
    expect((await app.inject({ method: 'GET', url: `/api/releases/${releaseA}/experiments` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/releases/${releaseA}/experiments/summary` })).statusCode).toBe(404);
    caller = asA;
    const own = (await app.inject({ method: 'GET', url: `/api/releases/${releaseA}/experiments` })).json() as { variants: unknown[] };
    expect(own.variants).toHaveLength(1);
  });

  it('does not let another organization add a variant to its release', async () => {
    caller = asB;
    const response = await app.inject({ method: 'POST', url: `/api/releases/${releaseA}/experiments`, payload: { label: 'evil', config: {} } });
    expect(response.statusCode).toBe(404);
    expect(repo.listVariants(releaseA)).toEqual([]);
  });

  it('does not let another organization record outcomes against its variant', async () => {
    const variant = repo.createVariant({ releaseId: releaseA, label: 'control', config: '{}', weight: 0.5 });
    caller = asB;
    const response = await app.inject({
      method: 'POST',
      url: `/api/experiments/${variant.id}/assignments`,
      payload: { caseId: 'c1', variantId: variant.id, outcome: 'fail' },
    });
    expect(response.statusCode).toBe(404);
    expect(repo.listAssignments(variant.id)).toEqual([]);
    caller = asA;
    const own = await app.inject({
      method: 'POST',
      url: `/api/experiments/${variant.id}/assignments`,
      payload: { caseId: 'c1', variantId: variant.id, outcome: 'pass' },
    });
    expect(own.statusCode).toBe(201);
  });

  it('refuses a request without an organization', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/releases/${releaseA}/experiments` })).statusCode).toBe(401);
  });
});
