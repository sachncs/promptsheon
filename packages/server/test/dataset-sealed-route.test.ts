import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrationsFromDirectory, type OrgRole } from '@promptsheon/shared';
import { fileURLToPath } from 'node:url';
import { DatasetRepo } from '../src/repos/dataset.js';
import { registerDatasetRoutes } from '../src/routes/dataset.js';
import { seedCapability } from './application/release-fixtures.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));

describe('the cases of a sealed dataset', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let sealedId: string;
  let openId: string;

  const build = async (role: OrgRole) => {
    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('org-1', role);
      done();
    });
    registerDatasetRoutes(app, new DatasetRepo(db));
    await app.ready();
  };
  const cases = (id: string) => app.inject({ method: 'GET', url: `/api/datasets/${id}/cases` });

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    openId = seedCapability(db, 'org-1', 'cap-1').datasetId;
    const repo = new DatasetRepo(db);
    sealedId = repo.createInOrg({ capabilityId: 'cap-1', name: 'Held out', sealed: true }, 'org-1')!.id;
    repo.addCaseInOrg(sealedId, 'org-1', { inputs: '{"q":"secret test"}', expected: '"a"', description: '' });
    repo.addCaseInOrg(openId, 'org-1', { inputs: '{"q":"dev"}', expected: '"b"', description: '' });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it.each(['editor', 'approver', 'viewer'] as const)('are hidden from a %s, who may still read open datasets', async (role) => {
    await build(role);
    const sealed = await cases(sealedId);
    expect(sealed.statusCode).toBe(403);
    expect(sealed.body).not.toContain('secret test');
    expect((await cases(openId)).statusCode).toBe(200);
  });

  it.each(['editor', 'approver'] as const)('cannot be added to, removed or deleted by a %s, who may still change open datasets', async (role) => {
    await build(role);
    const [sealedCase] = new DatasetRepo(db).findCasesInOrg(sealedId, 'org-1')!;
    const added = await app.inject({ method: 'POST', url: `/api/datasets/${sealedId}/cases`, payload: { inputs: '{"q":"planted"}', expected: '"x"' } });
    expect(added.statusCode).toBe(403);
    expect(added.json()).toEqual({ error: { code: 'DATASET_SEALED', message: 'only admins may change a sealed dataset' } });
    expect((await app.inject({ method: 'DELETE', url: `/api/datasets/${sealedId}/cases/${sealedCase!.id}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/datasets/${sealedId}` })).statusCode).toBe(403);
    const sealed = new DatasetRepo(db);
    expect(sealed.findByIdInOrg(sealedId, 'org-1')).not.toBeNull();
    expect(sealed.findCasesInOrg(sealedId, 'org-1')!.map((item) => item.inputs)).toEqual(['{"q":"secret test"}']);

    expect((await app.inject({ method: 'POST', url: `/api/datasets/${openId}/cases`, payload: { inputs: '{"q":"more"}', expected: '"c"' } })).statusCode).toBe(201);
  });

  it('may be changed by an admin', async () => {
    await build('admin');
    expect((await app.inject({ method: 'POST', url: `/api/datasets/${sealedId}/cases`, payload: { inputs: '{"q":"new"}', expected: '"d"' } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'DELETE', url: `/api/datasets/${sealedId}` })).statusCode).toBe(204);
    expect(new DatasetRepo(db).findByIdInOrg(sealedId, 'org-1')).toBeNull();
  });

  it('are visible to an admin', async () => {
    await build('admin');
    const sealed = await cases(sealedId);
    expect(sealed.statusCode).toBe(200);
    expect(sealed.body).toContain('secret test');
  });
});
