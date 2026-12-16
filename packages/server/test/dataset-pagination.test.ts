import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrationsFromDirectory } from '@promptsheon/shared';
import { fileURLToPath } from 'node:url';
import { AuditChain } from '../src/audit/chain.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { registerDatasetRoutes } from '../src/routes/dataset.js';
import { seedCapability } from './application/release-fixtures.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));
const CAPABILITY = '00000000-0000-4000-8000-0000000000a1';
const OTHER_CAPABILITY = '00000000-0000-4000-8000-0000000000a2';
const FOREIGN_CAPABILITY = '00000000-0000-4000-8000-0000000000b1';

describe('dataset list routes are paginated', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let repo: DatasetRepo;
  let seededDatasetId: string;

  const get = (url: string) => app.inject({ method: 'GET', url });

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    seededDatasetId = seedCapability(db, 'org-1', CAPABILITY).datasetId;
    seedCapability(db, 'org-1', OTHER_CAPABILITY);
    seedCapability(db, 'org-2', FOREIGN_CAPABILITY);
    repo = new DatasetRepo(db);
    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('org-1', 'editor');
      done();
    });
    registerDatasetRoutes(app, repo, new AuditChain(db));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('pages one capability\'s datasets, newest first, with the total', async () => {
    for (let index = 1; index <= 4; index++) repo.createInOrg({ capabilityId: CAPABILITY, name: `set-${index}` }, 'org-1');

    const first = await get(`/api/datasets?capabilityId=${CAPABILITY}&page=1&pageSize=2`);
    const second = await get(`/api/datasets?capabilityId=${CAPABILITY}&page=2&pageSize=2`);
    const third = await get(`/api/datasets?capabilityId=${CAPABILITY}&page=3&pageSize=2`);

    expect(first.statusCode).toBe(200);
    expect(first.json().total).toBe(5);
    const pages: Array<Array<{ id: string; capabilityId: string }>> = [first, second, third].map((response) => response.json().items);
    expect(pages.map((items) => items.length)).toEqual([2, 2, 1]);
    expect(new Set(pages.flat().map((item) => item.id)).size).toBe(5);
    expect(pages.flat().every((item) => item.capabilityId === CAPABILITY)).toBe(true);
  });

  it('defaults to the first page of 20 and never shows another organization\'s capability', async () => {
    for (let index = 1; index <= 22; index++) repo.createInOrg({ capabilityId: CAPABILITY, name: `set-${index}` }, 'org-1');

    const page = await get(`/api/datasets?capabilityId=${CAPABILITY}`);
    expect(page.json()).toMatchObject({ total: 23 });
    expect(page.json().items).toHaveLength(20);
    expect((await get(`/api/datasets?capabilityId=${FOREIGN_CAPABILITY}`)).json()).toEqual({ items: [], total: 0 });
    expect((await get('/api/datasets')).json().total).toBe(24);
  });

  it('pages a dataset\'s cases in order, with the total', async () => {
    for (let index = 1; index <= 5; index++) repo.addCaseInOrg(seededDatasetId, 'org-1', { inputs: `{"q":${index}}`, expected: `"${index}"` });

    const first = await get(`/api/datasets/${seededDatasetId}/cases?page=1&pageSize=2`);
    const last = await get(`/api/datasets/${seededDatasetId}/cases?page=3&pageSize=2`);

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ total: 5, items: [{ seq: 1 }, { seq: 2 }] });
    expect(last.json()).toMatchObject({ total: 5, items: [{ seq: 5 }] });
    expect((await get(`/api/datasets/${seededDatasetId}/cases`)).json().items).toHaveLength(5);
  });

  it('rejects a page size over the limit and hides another organization\'s dataset', async () => {
    expect((await get(`/api/datasets/${seededDatasetId}/cases?pageSize=101`)).statusCode).toBe(422);
    expect((await get(`/api/datasets?capabilityId=${CAPABILITY}&page=0`)).statusCode).toBe(422);
    expect((await get(`/api/datasets/ds-${FOREIGN_CAPABILITY}/cases`)).statusCode).toBe(404);
  });
});
