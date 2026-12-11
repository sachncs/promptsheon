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

  it('are visible to an admin', async () => {
    await build('admin');
    const sealed = await cases(sealedId);
    expect(sealed.statusCode).toBe(200);
    expect(sealed.body).toContain('secret test');
  });
});
